// gateway.js — the Hermes gateway client the shell speaks.
//
// REST for reads (same-origin, so the SPA session cookie just works) and JSON-RPC
// 2.0 over /api/ws for actions. Verified against the running gateway:
//   GET  /api/profiles                      → { profiles:[…], current }
//   GET  /api/sessions?limit=N              → { sessions:[…] }
//   GET  /api/sessions/<id>/messages?limit  → { messages:[…] }
//   WS   /api/ws  {jsonrpc:"2.0",id,method,params}
//        session.create {}                  → { session_id }
//        session.archive {session_id}       → {}
//        prompt.submit {session_id,text,submission_id} → { admission_id, ref, … }
//                     submission_id is the durable admission identity — required
//   events: {method:"event",params:{type,session_id,payload}}
//        message.start · message.complete · status.update · session.info · error

export class GatewayError extends Error {}

export class Gateway {
  constructor({ url } = {}) {
    this.url = url || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.state = 'idle';
    this.profile = null;
    this._retry = 0;
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  _emit(evt) { for (const fn of this.listeners) { try { fn(evt); } catch (e) { console.error(e); } } }

  connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return Promise.resolve();
    }
    this.state = 'connecting';
    this._emit({ type: 'conn', state: 'connecting' });
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      let settled = false;
      ws.onopen = () => {
        this.ws = ws;
        this.state = 'live';
        this._retry = 0;
        this._emit({ type: 'conn', state: 'live' });
        if (!settled) { settled = true; resolve(); }
      };
      ws.onerror = () => {
        this._emit({ type: 'conn', state: 'error' });
        if (!settled) { settled = true; reject(new GatewayError('gateway socket failed')); }
      };
      ws.onclose = (e) => {
        this.ws = null;
        this.state = 'down';
        for (const [, p] of this.pending) p.reject(new GatewayError(`socket closed (${e.code})`));
        this.pending.clear();
        this._emit({ type: 'conn', state: 'down', code: e.code });
        // honest reconnect: back off, and say so
        const wait = Math.min(8000, 400 * 2 ** this._retry++);
        setTimeout(() => this.connect().catch(() => {}), wait);
      };
      ws.onmessage = (m) => this._receive(m.data);
    });
  }

  _receive(raw) {
    let obj;
    try { obj = JSON.parse(raw); } catch { return; }
    if (obj.id !== undefined && this.pending.has(obj.id)) {
      const p = this.pending.get(obj.id);
      this.pending.delete(obj.id);
      if (obj.error) p.reject(new GatewayError(obj.error.message || JSON.stringify(obj.error)));
      else p.resolve(obj.result);
      return;
    }
    if (obj.method === 'event' && obj.params) {
      this._emit({ type: 'event', event: obj.params.type, sessionId: obj.params.session_id, payload: obj.params.payload || {} });
    }
  }

  async ready() {
    if (this.state === 'live' && this.profile) return this;
    await this.connect();
    const prof = await this.get('/api/profiles/active').catch(() => null);
    this.profile = prof && (prof.current || prof.active) ? (prof.current || prof.active) : 'default';
    return this;
  }

  rpc(method, params = {}, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new GatewayError('gateway not connected'));
        return;
      }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new GatewayError(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  async get(path) {
    const res = await fetch(path, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) throw new GatewayError(`${path} → HTTP ${res.status}`);
    return res.json();
  }

  /* ── reads ─────────────────────────────────────────────────────────── */
  async sessions(limit = 30) {
    const q = new URLSearchParams({ limit: String(limit) });
    if (this.profile && this.profile !== 'default') q.set('profile', this.profile);
    const data = await this.get(`/api/sessions?${q}`);
    const rows = data.sessions || [];
    return rows
      .filter((s) => !s.archived && !s.hidden)
      .map((s) => ({
        id: s.id,
        title: (s.display_name && String(s.display_name).trim())
          || prettyTitle(s.title, s.session_key, s.id),
        updated: s.last_active || s.last_activity_at || s.started_at || null,
        messages: s.message_count || 0,
        pinned: !!s.pinned,
        unread: !!s.unread,
        running: !!s.running,
        source: s.source || s.created_source || '',
      }))
      .sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || ((b.updated || 0) - (a.updated || 0)));
  }

  async messages(sessionId, limit = 60) {
    const data = await this.get(`/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}`);
    const rows = (data.messages || []).map(normaliseMessage).filter(Boolean);
    return rows
      .map((m, i) => ({ m, i, key: typeof m.at === 'number' ? m.at : (m.id ?? i) }))
      .sort((a, b) => (a.key - b.key) || (a.i - b.i))
      .map((x) => x.m);
  }

  /* ── actions ───────────────────────────────────────────────────────── */
  async submit(sessionId, text, { apiText = null } = {}) {
    // submission_id is not optional on this backend: it is the durable admission identity,
    // and prompt.submit answers 4001 invalid_params without it.
    const r = await this.rpc('prompt.submit', {
      session_id: sessionId,
      text,
      // api_text is the model-facing text when it differs from the persisted row: this is how
      // the shell gives the model the bot's inner state without putting it in the transcript.
      ...(apiText ? { api_text: apiText } : {}),
      submission_id: crypto.randomUUID(),
    }, 60000);
    return { admissionId: (r && (r.admission_id || r.id)) || null, result: r };
  }

  async createSession(opts = {}) {
    const params = { source: 'gui', ...opts };
    const r = await this.rpc('session.create', params);
    const sid = r && (r.session_id || r.id);
    if (!sid) throw new GatewayError('session.create returned no id');
    return sid;
  }

  async archive(sessionId) {
    try { await this.rpc('session.archive', { session_id: sessionId }, 8000); } catch { /* best effort */ }
  }
}

/* A title is either real, or a machine key we must never show as if it were a name. */
export function prettyTitle(title, key, id) {
  const t = String(title || '').trim();
  if (t && !/^agent:main:/.test(t) && t.length <= 90) return t;
  const k = String(t || key || '');
  const tail = (k.match(/([0-9a-f]{6,})$/i) || [])[1] || String(id || '').slice(-6);
  const kind = k.split(':')[0] === 'agent' ? 'session' : (k.split(':')[0] || 'session');
  return `${kind} · ${tail.slice(0, 6)}`;
}

/* One message from the gateway → the shape the renderer wants. The gateway mixes
   user/assistant/tool rows and assistant text can arrive as content blocks. */
export function normaliseMessage(m) {
  if (!m || !m.role) return null;
  if (m.role !== 'user' && m.role !== 'assistant') return null;
  let text = '';
  if (typeof m.content === 'string') text = m.content;
  else if (Array.isArray(m.content)) {
    text = m.content
      .map((part) => (typeof part === 'string' ? part : part && (part.text || part.content) ? (part.text || part.content) : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (!text) text = m.text || '';
  text = String(text).trim();
  if (!text) return null;

  // Scaffolding the gateway stores for its own bookkeeping — never a message to a person.
  const INTERNAL = [
    /^\[?context compaction/i, /^\[context compaction/i, /^\[important:.*background process/i,
    /^\[internal notification/i, /^\[system:/i, /^\[out-of-band user message/i,
    /do not treat it as user input/i, /memory-context>/i, /^__hermes_pipe_/i,
  ];
  if (INTERNAL.some((re) => re.test(text))) {
    // keep the fact that something happened, as a quiet notice rather than a bubble
    const kind = /background process/i.test(text) ? 'background update'
      : /context compaction/i.test(text) ? 'context compacted'
        : /internal notification/i.test(text) ? 'gateway notice'
          : 'system note';
    return { id: m.id ?? null, role: 'notice', text: kind, at: m.created_at || m.timestamp || null };
  }
  return { id: m.id ?? null, role: m.role, text, at: m.created_at || m.timestamp || null };
}
