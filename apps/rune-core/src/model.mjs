// model adapters. One interface: decide({prompt, messages, tools}) -> decision
//
//   { kind: 'tool', tool: 'read_file', args: {path}, callId }
//   { kind: 'answer', text }
//
// 'ScriptedModel' is for tests (deterministic). 'GatewayModel' is the real thing: it
// drives a throwaway Hermes session over the gateway's JSON-RPC, so the engine needs no
// provider credentials of its own and the tokens land on whatever model the gateway runs.

const PROTOCOL = `You are the decision function of an agent runtime.
Reply with ONE JSON object and nothing else.
To call one tool: {"kind":"tool","tool":"<name>","args":{...}}
To call several at once (they run in parallel): {"kind":"tools","calls":[{"tool":"<name>","args":{...}}, ...]}
To answer: {"kind":"answer","text":"<your answer>"}
Available tools are listed in the user message. Never invent tool names or arguments.`;

export class ScriptedModel {
  constructor(decisions = []) { this.queue = [...decisions]; this.calls = 0; }
  async decide() {
    this.calls += 1;
    const next = this.queue.shift();
    if (!next) throw new Error('scripted model exhausted: no decision queued');
    return typeof next === 'function' ? next(this.calls) : next;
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
  /**
   * @param {{cookieFile: string, gateway?: string, model?: string, provider?: string, timeoutMs?: number}} opts
   */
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
  }

  async connect() {
    if (this.ws) return;
    const { readFileSync } = await import('node:fs');
    const raw = JSON.parse(readFileSync(this.cookieFile, 'utf8'));
    const cookie = (Array.isArray(raw) ? raw : []).map((l) => String(l).split(';')[0].trim()).join('; ');

    const ticketRes = await fetch(`${this.base}/api/webapp/socket-ticket?socket=gateway`, {
      method: 'POST', headers: { cookie },
    });
    if (!ticketRes.ok) throw new Error(`ticket mint failed: ${ticketRes.status} ${await ticketRes.text()}`);
    const { ticket } = await ticketRes.json();

    const url = `${this.base.replace(/^http/, 'ws')}/api/ws?ticket=${encodeURIComponent(ticket)}`;
    this.ws = new WebSocket(url);
    this.ws.addEventListener('message', (m) => {
      let obj; try { obj = JSON.parse(m.data); } catch { return; }
      if (obj.id !== undefined && this.pending.has(obj.id)) {
        const p = this.pending.get(obj.id); this.pending.delete(obj.id);
        obj.error ? p.reject(new Error(obj.error.message || 'rpc error')) : p.resolve(obj.result);
      }
    });
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('gateway socket failed')), { once: true });
    });
  }

  rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  async _session() {
    if (this.sessionId) return this.sessionId;
    await this.connect();
    const r = await this.rpc('session.create', { source: 'gui', model: this.model, provider: this.provider });
    this.sessionId = r.session_id || r.id;
    if (!this.sessionId) throw new Error('gateway returned no session id');
    return this.sessionId;
  }

  async _messages(sid) {
    const cookie = await this._cookieAsync();
    const res = await fetch(`${this.base}/api/sessions/${encodeURIComponent(sid)}/messages?limit=40`, { headers: { cookie } });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.messages || []).filter((m) => m.role === 'assistant').map((m) => String(m.content ?? m.text ?? ''));
  }

  async _cookieAsync() {
    const { readFileSync } = await import('node:fs');
    const raw = JSON.parse(readFileSync(this.cookieFile, 'utf8'));
    return (Array.isArray(raw) ? raw : []).map((l) => String(l).split(';')[0].trim()).join('; ');
  }

  async decide({ prompt, messages = [], tools = [] }) {
    const sid = await this._session();
    const before = (await this._messages(sid)).length;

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

    // submission_id is the durable admission identity; without it prompt.submit answers 4001
    await this.rpc('prompt.submit', { session_id: sid, text, submission_id: crypto.randomUUID() });

    const started = Date.now();
    while (Date.now() - started < this.timeoutMs) {
      await new Promise((r) => setTimeout(r, 1200));
      const replies = await this._messages(sid);
      if (replies.length > before) return parseDecision(replies[replies.length - 1]);
    }
    throw new Error('gateway model timed out');
  }

  close() { try { this.ws?.close(); } catch { /* already gone */ } }
}
