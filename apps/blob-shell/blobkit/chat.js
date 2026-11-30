// chat.js — the Hermes window, wired to the live gateway.
//
// Reads:  /api/sessions, /api/sessions/<id>/messages
// Writes: prompt.submit over /api/ws, and it says so when the gateway is down
// instead of inventing a reply. There is no demo path in this file on purpose.

import { Aura } from './aura.js';

/* Minimal, safe inline markdown: **bold**, `code`, and paragraph breaks. Built as nodes,
   so message text is never parsed as HTML. */
function richNodes(text) {
  const out = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0, m;
  while ((m = pattern.exec(text))) {
    if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('**')) {
      const b = document.createElement('strong');
      b.textContent = tok.slice(2, -2);
      out.push(b);
    } else {
      const c = document.createElement('code');
      c.textContent = tok.slice(1, -1);
      out.push(c);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(document.createTextNode(text.slice(last)));
  return out;
}

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

export function mountChat(root, gateway, opts = {}) {
  const NEW = opts.newSession || {};   // { model, provider } for sessions this shell creates
  root.replaceChildren();

  const wrap = el('div', 'chatwrap');
  const side = el('div', 'chatside');
  const lab = el('div', 'lab', 'sessions');
  const filter = el('input', 'chatfilter');
  filter.placeholder = 'Filter…';
  filter.addEventListener('input', () => paintSessions());
  const list = el('div', 'chatlist');
  side.append(lab, filter, list);
  let query = '';

  const main = el('div', 'chatmain');
  const head = el('div', 'chathead');
  const title = el('b', null, 'Connecting…');
  const state = el('span', 'chatstate', 'gateway');
  const newBtn = el('button', 'newbtn', '＋');
  newBtn.title = 'New session';
  const mood = el('span', 'moodchip');      // the bot's face: aura.js drives it
  head.append(title, state, mood, newBtn);
  const thread = el('div', 'chatthread');
  const foot = el('div', 'composer');
  const input = el('input');
  input.placeholder = 'Message Hermes…';
  const send = el('button', 'sendbtn', '↑');
  foot.append(input, send);
  main.append(head, thread, foot);
  wrap.append(side, main);
  root.append(wrap);

  const S = { sessions: [], active: null, messages: [], busy: false, status: '', error: null };
  const aura = new Aura(opts.bot || 'hermes');

  const paintMood = () => {
    const e = aura.expression;
    const glyph = { bright: '◕', content: '•', curious: '?', focused: '◎', tired: '–', prickly: '·' }[e.face] || '•';
    mood.textContent = glyph;
    mood.dataset.face = e.face;
    mood.style.color = e.glow;
    mood.title = `${aura.bot} feels ${e.face} · energy ${(e.energy * 100) | 0}%`
      + ` · curiosity ${(e.needs.curiosity * 100) | 0}%`
      + ` · rest ${(e.needs.rest * 100) | 0}%`
      + ` · recognition ${(e.needs.recognition * 100) | 0}%`;
  };

  const paintState = () => {
    state.textContent = gateway.state === 'live' ? (S.busy ? 'working…' : 'live') : gateway.state;
    state.dataset.state = gateway.state === 'live' ? (S.busy ? 'busy' : 'live') : 'down';
  };

  const paintSessions = () => {
    list.replaceChildren();
    query = (filter.value || '').trim().toLowerCase();
    const rows = S.sessions.filter((s) => !query || s.title.toLowerCase().includes(query));
    if (!rows.length) {
      list.append(el('div', 'empty', gateway.state === 'live' ? 'no sessions match' : 'not connected'));
      return;
    }
    // recent → yesterday → older, because 40 flat titles tell you nothing
    const buckets = new Map();
    for (const s of rows) {
      const key = s.pinned ? 'Pinned' : bucketOf(s.updated);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(s);
    }
    for (const [name, group] of buckets) {
      if (name) list.append(el('div', 'grouphead', name));
      for (const s of group) {
        const row = el('div', `srow${s.id === S.active ? ' on' : ''}`);
        row.append(el('span', null, s.title));
        if (s.running) row.append(el('i', 'run', '•'));
        const age = relAge(s.updated);
        if (age) row.append(el('i', null, age));
        row.addEventListener('click', () => open(s.id));
        list.append(row);
      }
    }
  };

  const paintThread = () => {
    thread.replaceChildren();
    if (S.error) {
      const err = el('div', 'chatError', S.error);
      thread.append(err);
    }
    if (!S.messages.length && !S.error) {
      const box = el('div', 'emptybox');
      box.append(el('div', 'empty', gateway.state === 'live'
        ? 'Nothing here yet — this window sends to the real gateway.'
        : 'The gateway is not connected.'));
      const chips = el('div', 'starters');
      for (const prompt of ['What changed today?', 'Summarise this session', 'Open a new bot chat']) {
        const c = el('button', 'starter', prompt);
        c.addEventListener('click', () => { input.value = prompt; input.focus(); });
        chips.append(c);
      }
      box.append(chips);
      thread.append(box);
    }
    for (const m of S.messages) {
      if (m.role === 'notice') {
        const n = el('div', 'noticeline');
        n.append(el('i', null, m.text));
        thread.append(n);
        continue;
      }
      const t = el('div', `turn ${m.role === 'user' ? 'you' : ''}`);
      const head = el('div', 'turnhead');
      head.append(el('span', 'av', m.role === 'user' ? 'Y' : 'H'));
      head.append(el('b', null, m.role === 'user' ? 'You' : (S.activeTitle || 'Hermes')));
      const when = clockOf(m.at);
      if (when) head.append(el('i', 'when', when));
      t.append(head);
      const body = el('div', 'turnbody');
      for (const para of m.text.split(/\n{2,}/)) {
        if (!para.trim()) continue;
        const p = document.createElement('p');
        p.append(...richNodes(para.trim()));
        body.append(p);
      }
      t.append(body);

      // collapse only when there is genuinely more than a glance's worth, and say how much
      const lines = m.text.split('\n').length;
      if (m.text.length > 900 || lines > 12) {
        body.classList.add('clamped');
        const hidden = Math.max(1, lines - 6);
        const more = el('button', 'turnmore', `Show ${hidden} more ${hidden === 1 ? 'line' : 'lines'}`);
        more.addEventListener('click', () => {
          const shut = body.classList.toggle('clamped');
          more.textContent = shut
            ? `Show ${hidden} more ${hidden === 1 ? 'line' : 'lines'}`
            : 'Collapse';
        });
        t.append(more);
      }
      thread.append(t);
    }
    if (S.status) thread.append(el('div', 'chatStatus', S.status));
    thread.scrollTop = thread.scrollHeight;
  };

  const repaint = () => { title.textContent = S.activeTitle || 'Hermes'; paintState(); paintSessions(); paintThread(); };

  async function loadSessions() {
    try {
      await gateway.ready();
      S.sessions = await gateway.sessions();
      if (!S.active && S.sessions.length) S.active = S.sessions[0].id;
      S.activeTitle = (S.sessions.find((s) => s.id === S.active) || {}).title;
      if (S.active) await loadMessages();
    } catch (e) {
      S.error = `Could not reach the gateway: ${e.message}`;
    }
    repaint();
  }

  async function loadMessages() {
    if (!S.active) return;
    try {
      S.messages = await gateway.messages(S.active);
      S.error = null;
    } catch (e) {
      S.error = `Could not read this session: ${e.message}`;
    }
  }

  async function open(id) {
    S.active = id;
    S.activeTitle = (S.sessions.find((s) => s.id === id) || {}).title;
    S.status = '';
    await loadMessages();
    repaint();
  }

  async function send_() {
    const text = input.value.trim();
    if (!text || S.busy) return;
    if (gateway.state !== 'live') {
      S.error = 'The gateway is not connected — nothing was sent.';
      repaint();
      return;
    }
    input.value = '';
    S.busy = true;
    S.status = 'sent · waiting for the gateway';
    S.error = null;
    S.messages = [...S.messages, { role: 'user', text }];
    repaint();
    try {
      if (!S.active) {
        S.active = await gateway.createSession(NEW);
        S.activeTitle = 'New session';
        S.sessions = await gateway.sessions();
      }
      aura.feels('asked', text.slice(0, 60));
      paintMood();
      await gateway.submit(S.active, text, { apiText: `${aura.brief()}\n\n${text}` });
      S.status = 'working…';
      repaint();
      poll();
    } catch (e) {
      S.busy = false;
      S.error = `Send failed: ${e.message}`;
      repaint();
    }
  }

  /* the gateway streams tool/status events; message bodies are read from the
     session transcript, so poll while a turn is in flight and stop when it lands */
  let pollTimer = 0;
  function poll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      const before = S.messages.length;
      await loadMessages();
      const grew = S.messages.length > before;
      if (grew || !S.busy) {
        S.busy = false;
        S.status = '';
        const last = S.messages[S.messages.length - 1];
        if (last && last.role === 'assistant') aura.feels('task_done', last.text.slice(0, 60));
        paintMood();
        repaint();
        return;
      }
      repaint();
      pollTimer = setTimeout(poll, 1200);
    }, 900);
  }

  gateway.on((evt) => {
    if (evt.type === 'conn') { paintState(); if (evt.state === 'live') loadSessions(); return; }
    if (evt.type !== 'event') return;
    if (evt.event === 'status.update' && evt.payload.text) {
      S.status = String(evt.payload.text).slice(0, 160);
      repaint();
      return;
    }
    if (evt.event === 'message.complete' || evt.event === 'message.start') {
      if (evt.sessionId === S.active) {
        loadMessages().then(() => { if (evt.event === 'message.complete') { S.busy = false; S.status = ''; } repaint(); });
      } else {
        gateway.sessions().then((rows) => { S.sessions = rows; paintSessions(); }).catch(() => {});
      }
      return;
    }
    if (evt.event === 'error') {
      S.busy = false;
      S.status = '';
      S.error = String(evt.payload.message || evt.payload.text || 'the gateway reported an error');
      repaint();
    }
  });

  newBtn.addEventListener('click', async () => {
    try {
      S.active = await gateway.createSession(NEW);
      S.activeTitle = 'New session';
      S.messages = [];
      S.status = '';
      S.error = null;
      S.sessions = await gateway.sessions();
      repaint();
      input.focus();
    } catch (e) {
      S.error = `Could not create a session: ${e.message}`;
      repaint();
    }
  });
  send.addEventListener('click', send_);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send_(); } });

  paintMood();
  loadSessions();
  const api = {
    refresh: loadSessions, open, state: S, aura,
    setBotName(name) {
      if (!name) return;
      S.activeTitle = name;
      title.textContent = name;
      aura.bot = name;
      aura.traits = Object.assign({}, aura.traits);   // keep the shape, reload the record below
      aura.load();
      paintMood();
      repaint();
      // a bot's own profile sessions are scoped by name in the gateway; refresh in place
      loadSessions();
    },
  };
  root.__chat = api;                 // the shell and tests drive the same instance
  return api;
}

function clockOf(ts) {
  if (!ts) return '';
  const ms = ts > 1e11 ? ts : ts * 1000;
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function bucketOf(ts) {
  if (!ts) return '';
  const secs = Math.max(0, Date.now() / 1000 - (ts > 1e11 ? ts / 1000 : ts));
  if (secs < 86400) return 'Today';
  if (secs < 172800) return 'Yesterday';
  return 'Earlier';
}

function relAge(ts) {
  if (!ts) return '';
  const secs = Math.max(0, Date.now() / 1000 - (ts > 1e11 ? ts / 1000 : ts));
  if (secs < 60) return 'now';
  if (secs < 3600) return `${Math.round(secs / 60)}m`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h`;
  return `${Math.round(secs / 86400)}d`;
}
