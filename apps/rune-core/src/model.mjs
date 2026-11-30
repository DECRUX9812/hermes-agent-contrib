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
 * Reassembles provider frames into text, resolving the chunk semantics explicitly:
 *
 *   delta       frames carry an absolute `offset` (Hermes: verified, 1..13 frames/turn)
 *   cumulative  frames carry the whole text so far, no offset ("One", "One Two", ...)
 *   unknown     no offset and not recognisably cumulative — assembled, never authoritative
 *
 * Replays contribute nothing: an offset already passed yields only its new tail, and a
 * frame that is a prefix of what we already hold is a rewind, not more text.
 */
export class DeltaAssembler {
  constructor() {
    this.text = '';
    this.mode = null;          // null | 'delta' | 'cumulative' | 'unknown'
    this.frames = 0;
    this.duplicates = 0;
    this.gaps = 0;
  }

  /** @returns {{chunk: string, kind: 'chunk'|'duplicate'|'replay'|'overlap'|'gap-resync'}} */
  push({ offset, text } = {}) {
    const incoming = String(text ?? '');
    if (!incoming) { this.duplicates += 1; return { chunk: '', kind: 'duplicate' }; }
    this.frames += 1;

    if (typeof offset === 'number') {
      this.mode = this.mode || 'delta';
      const known = this.text.length;
      if (offset === known) { this.text += incoming; return { chunk: incoming, kind: 'chunk' }; }
      if (offset < known) {                          // already seen, or overlapping
        const fresh = incoming.slice(known - offset);
        this.duplicates += 1;
        if (!fresh) return { chunk: '', kind: 'duplicate' };
        this.text += fresh;
        return { chunk: fresh, kind: 'overlap' };
      }
      this.gaps += 1;                                // a frame went missing: mark, never repair
      this.text += incoming;
      return { chunk: incoming, kind: 'gap-resync' };
    }

    // no offset: a frame that rewinds to a prefix of what we hold is a replay
    if (this.text && this.text.startsWith(incoming)) {
      this.duplicates += 1;
      return { chunk: '', kind: 'replay' };
    }
    if (this.text && incoming.startsWith(this.text)) {
      this.mode = 'cumulative';
      const fresh = incoming.slice(this.text.length);
      this.text = incoming;
      return { chunk: fresh, kind: 'chunk' };
    }
    this.text += incoming;
    this.mode = this.mode || 'unknown';
    return { chunk: incoming, kind: 'chunk' };
  }

  /** True only when the semantics are known and no frame was lost. */
  get authoritative() { return (this.mode === 'delta' || this.mode === 'cumulative') && this.gaps === 0; }

  /** The record the engine stores on the turn alongside the reply. */
  report(complete) {
    const norm = (s) => String(s ?? '').replace(/\s+$/, '');
    const matches = typeof complete === 'string' ? norm(this.text) === norm(complete) : null;
    return {
      assembled: this.text,
      authoritative: this.authoritative && matches !== false,
      mode: this.mode || 'unknown',
      frameCount: this.frames,
      gapCount: this.gaps,
      duplicateCount: this.duplicates,
      assembledMatchesComplete: matches,
    };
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
      case 'message.complete': {
        const complete = String(payload.text ?? payload.content ?? turn.assembler.text ?? '');
        turn.text = complete;
        // the assembled partials are checked against the authoritative text here, once
        this._lastMeta = turn.assembler.report(complete);
        turn.finish(null);
        break;
      }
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

    const decision = parseDecision(reply);
    if (this._lastMeta) { decision.streamReport = this._lastMeta; this._lastMeta = null; }
    return decision;
  }

  close() { try { this.ws?.close(); } catch { /* already gone */ } }
}
