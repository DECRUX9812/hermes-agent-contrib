// model adapters. One interface:
//
//   decide({prompt, messages, tools, onDelta}) -> decision
//     { kind: 'tool', tool, args } | { kind: 'tools', calls: [...] } | { kind: 'answer', text }
//
// onDelta(chunk) is called as text arrives, so the engine can record partials while the model
// is still generating. Partials are advisory: only the finished reply is ever parsed.
//
// 'ScriptedModel' is for tests. 'GatewayModel' drives a throwaway Hermes session over the
// gateway's JSON-RPC and streams its real `message.delta` events, so this package holds no
// provider credentials.

const PROTOCOL = `You are the decision function of an agent runtime.
Reply with ONE JSON object and nothing else.
To call one tool: {"kind":"tool","tool":"<name>","args":{...}}
To call several at once (they run in parallel): {"kind":"tools","calls":[{"tool":"<name>","args":{...}}, ...]}
To answer: {"kind":"answer","text":"<your answer>"}
Available tools are listed in the user message. Never invent tool names or arguments.`;

/**
 * Reassembles the gateway's message.delta frames into text.
 * Frames carry an absolute `offset`, so a duplicate or a gap is detectable instead of
 * silently duplicated into the answer.
 */
export class DeltaAssembler {
  constructor() { this.text = ''; this.frames = 0; this.duplicates = 0; this.gaps = 0; }

  /** @returns {{chunk: string, kind: 'chunk'|'duplicate'|'gap-resync'}} */
  push({ offset, text }) {
    const chunk = String(text ?? '');
    if (!chunk) return { chunk: '', kind: 'duplicate' };
    if (typeof offset !== 'number') {                     // no offset: trust the frame
      this.text += chunk; this.frames += 1;
      return { chunk, kind: 'chunk' };
    }
    const known = this.text.length;
    if (offset === known) {                               // the expected next frame
      this.text += chunk; this.frames += 1;
      return { chunk, kind: 'chunk' };
    }
    if (offset < known) {                                 // already seen (or overlapping)
      const fresh = chunk.slice(known - offset);
      this.duplicates += 1;
      if (!fresh) return { chunk: '', kind: 'duplicate' };
      this.text += fresh;
      return { chunk: fresh, kind: 'duplicate' };
    }
    this.gaps += 1;                                       // missed frames: resync at the offset
    this.text += chunk;
    return { chunk, kind: 'gap-resync' };
  }
}

export class ScriptedModel {
  /** decisions may be objects, or functions (callCount, onDelta) => decision */
  constructor(decisions = []) { this.queue = [...decisions]; this.calls = 0; this.seen = []; }
  async decide({ messages = [], onDelta } = {}) {
    this.calls += 1;
    this.seen.push(messages.length);
    const next = this.queue.shift();
    if (!next) throw new Error('scripted model exhausted: no decision queued');

    const decision = typeof next === 'function' ? next(this.calls, onDelta) : next;
    const stream = typeof next === 'object' && next ? next.stream : undefined;
    if (stream && onDelta) {
      for (const piece of String(stream).match(/[\s\S]{1,4}/g) || []) onDelta(piece);
    }
    return decision;
  }
}

export function parseDecision(text) {
  if (!text || typeof text !== 'string') throw new Error('empty model reply');
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error(`model did not return JSON: ${text.slice(0, 120)}`);
  const obj = JSON.parse(raw.slice(start, end + 1));
  if (obj.kind === 'tools' || Array.isArray(obj.calls)) {
    const calls = (obj.calls || [])
      .filter((c) => c && c.tool)
      .map((c) => ({ tool: String(c.tool), args: c.args || {} }));
    if (!calls.length) throw new Error('tools decision without any usable call');
    return { kind: 'tools', calls };
  }
  if (obj.kind === 'tool') {
    if (!obj.tool) throw new Error('tool decision without a tool name');
    return { kind: 'tool', tool: String(obj.tool), args: obj.args || {} };
  }
  if (obj.kind === 'answer') return { kind: 'answer', text: String(obj.text ?? '') };
  if (obj.tool) return { kind: 'tool', tool: String(obj.tool), args: obj.args || {} };
  if (obj.answer) return { kind: 'answer', text: String(obj.answer) };
  throw new Error(`unrecognised decision: ${JSON.stringify(obj).slice(0, 120)}`);
}

export class GatewayModel {
  constructor(opts = {}) {
    this.cookieFile = opts.cookieFile || '/home/decrux/.hermes-webapp/cache/scratch/webapp-cookies.json';
    this.base = opts.gateway || 'http://127.0.0.1:9120';
    this.model = opts.model || 'deepseek-v4.1-flash';
    this.provider = opts.provider || 'opencode-go';
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.sessionId = null;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.turn = null;
  }

  async _cookie() {
    const { readFileSync } = await import('node:fs');
    const raw = JSON.parse(readFileSync(this.cookieFile, 'utf8'));
    return (Array.isArray(raw) ? raw : []).map((l) => String(l).split(';')[0].trim()).join('; ');
  }

  async connect() {
    if (this.ws) return;
    const cookie = await this._cookie();
    const ticketRes = await fetch(`${this.base}/api/webapp/socket-ticket?socket=gateway`, { method: 'POST', headers: { cookie } });
    if (!ticketRes.ok) throw new Error(`ticket mint failed: ${ticketRes.status} ${await ticketRes.text()}`);
    const { ticket } = await ticketRes.json();

    const url = `${this.base.replace(/^http/, 'ws')}/api/ws?ticket=${encodeURIComponent(ticket)}`;
    this.ws = new WebSocket(url);
    this.ws.addEventListener('message', (m) => this._onFrame(m));
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('gateway socket failed')), { once: true });
    });
  }

  /** Frames are {jsonrpc,id,result} replies and {method:'event', params:{type, payload}} events. */
  _onFrame(message) {
    let frame; try { frame = JSON.parse(message.data); } catch { return; }

    if (frame.id !== undefined && this.pending.has(frame.id)) {
      const p = this.pending.get(frame.id); this.pending.delete(frame.id);
      frame.error ? p.reject(new Error(frame.error.message || 'rpc error')) : p.resolve(frame.result);
      return;
    }
    if (frame.method !== 'event' && frame.method !== 'notification') return;

    const params = frame.params || {};
    const payload = params.payload || {};
    if (params.session_id && this.sessionId && params.session_id !== this.sessionId) return;

    const turn = this.turn;
    if (!turn) return;

    switch (params.type) {
      case 'message.start':
        turn.started = true;
        break;
      case 'message.delta': {
        const { chunk } = turn.assembler.push({ offset: payload.offset, text: payload.text });
        if (chunk) turn.onDelta(chunk, { offset: payload.offset });
        break;
      }
      case 'message.complete':
        turn.text = String(payload.text ?? payload.content ?? turn.assembler.text ?? '');
        turn.finish(null);
        break;
      case 'turn.error':
      case 'error': {
        const detail = payload.message || payload.error || 'gateway reported a turn error';
        turn.finish(new Error(String(detail)));
        break;
      }
      default:
        break;
    }
  }

  rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  async _ensureSession() {
    if (this.sessionId) return this.sessionId;
    await this.connect();
    const r = await this.rpc('session.create', { source: 'gui', model: this.model, provider: this.provider });
    this.sessionId = r.session_id || r.id;
    if (!this.sessionId) throw new Error('gateway returned no session id');
    return this.sessionId;
  }

  async decide({ prompt, messages = [], tools = [], onDelta = () => {} }) {
    const sid = await this._ensureSession();

    const asText = (c) => (typeof c === 'string' ? c
      : c && typeof c === 'object' && typeof c.text === 'string' ? c.text
        : (() => { try { return JSON.stringify(c); } catch { return String(c); } })());
    const transcript = messages
      .map((m) => (m.role === 'tool' ? `TOOL ${m.name} -> ${asText(m.content).slice(0, 800)}` : `ASSISTANT: ${asText(m.content)}`))
      .join('\n');
    const text = [
      PROTOCOL,
      `Tools: ${JSON.stringify(tools.map((t) => ({ name: t.name, args: t.schema })))}`,
      transcript ? `Conversation so far:\n${transcript}` : '',
      `Task: ${prompt}`,
    ].filter(Boolean).join('\n\n');

    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.turn = null;
        reject(new Error('gateway model timed out'));
      }, this.timeoutMs);

      const turn = {
        assembler: new DeltaAssembler(),
        onDelta,
        started: false,
        text: '',
        finish(err) {
          clearTimeout(timer);
          this.turn = null;
          if (this.owner) this.owner.turn = null;
          err ? reject(err) : resolve(turn.text || turn.assembler.text);
        },
        owner: this,
      };
      this.turn = turn;

      this.rpc('prompt.submit', { session_id: sid, text, submission_id: crypto.randomUUID() })
        .catch((err) => { clearTimeout(timer); this.turn = null; reject(err); });
    });

    return parseDecision(reply);
  }

  close() { try { this.ws?.close(); } catch { /* already gone */ } }
}
