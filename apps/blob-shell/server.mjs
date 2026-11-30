// server.mjs — dev server for the blob shell.
//
// Why this exists: the shell must be same-origin with the gateway so the SPA
// session cookie applies and /api/ws can upgrade. The gateway does not serve
// arbitrary static folders (it 302s them), and it answers on :9120. So this
// listens on :9131, serves the shell, and proxies /api/* plus the /api/ws upgrade
// to the gateway with the session cookie attached.
//
//   node server.mjs            → http://127.0.0.1:9131/shell/desktop.html
//
// No dependencies. The cookie file is re-read whenever it changes; if it is missing
// the gateway answers 401 and the shell says so instead of pretending to be live.

import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const PORT = Number(process.env.BLOB_PORT || 9131);
const UPSTREAM = { host: '127.0.0.1', port: Number(process.env.GATEWAY_PORT || 9120) };
const COOKIE_FILE = process.env.HERMES_COOKIES
  || '/home/decrux/.hermes-webapp/cache/scratch/webapp-cookies.json';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

let cookieCache = { stamp: 0, value: '' };
function cookieHeader() {
  try {
    const st = fs.statSync(COOKIE_FILE);
    if (st.mtimeMs !== cookieCache.stamp) {
      const raw = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8'));
      const pairs = (Array.isArray(raw) ? raw : [])
        .map((line) => String(line).split(';')[0].trim())
        .filter(Boolean);
      cookieCache = { stamp: st.mtimeMs, value: pairs.join('; ') };
    }
  } catch {
    cookieCache = { stamp: 0, value: '' };
  }
  return cookieCache.value;
}

function proxyHttp(req, res) {
  const headers = { ...req.headers, host: `${UPSTREAM.host}:${UPSTREAM.port}` };
  delete headers.origin;
  delete headers.referer;
  const cookie = cookieHeader();
  if (cookie) headers.cookie = cookie;

  const upstream = http.request(
    { host: UPSTREAM.host, port: UPSTREAM.port, method: req.method, path: req.url, headers },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', (e) => {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `gateway unreachable: ${e.message}` }));
  });
  req.pipe(upstream);
}

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://x');
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/shell/desktop.html';
  const file = path.join(ROOT, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(ROOT)) { res.writeHead(403).end('forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/')) return proxyHttp(req, res);
  return serveStatic(req, res);
});

/* /api/ws wants a one-use ticket minted server-side (a bare session cookie is a 403).
   30s TTL, single use, so the proxy mints one per dial and the browser never sees auth. */
async function mintTicket() {
  try {
    const res = await fetch(
      `http://${UPSTREAM.host}:${UPSTREAM.port}/api/webapp/socket-ticket?socket=gateway`,
      { method: 'POST', headers: { cookie: cookieHeader() } },
    );
    if (!res.ok) return '';
    const data = await res.json();
    return data.ticket || '';
  } catch { return ''; }
}

/* WebSocket upgrade: mint a ticket, replay the handshake upstream with cookie + ticket,
   then splice the sockets. Without this /api/ws never becomes live. */
server.on('upgrade', async (req, socket, head) => {
  if (!req.url.startsWith('/api/')) { socket.destroy(); return; }
  let url = req.url;
  if (url.startsWith('/api/ws')) {
    const ticket = await mintTicket();
    if (ticket) url += (url.includes('?') ? '&' : '?') + 'ticket=' + encodeURIComponent(ticket);
  }
  const upstream = net.connect(UPSTREAM.port, UPSTREAM.host, () => {
    const cookie = cookieHeader();
    const lines = [`GET ${url} HTTP/1.1`];
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (key === 'host' || key === 'origin') continue;
      lines.push(`${k}: ${v}`);
    }
    lines.push(`host: ${UPSTREAM.host}:${UPSTREAM.port}`);
    if (cookie) lines.push(`cookie: ${cookie}`);
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`blob shell → http://127.0.0.1:${PORT}/shell/desktop.html`);
  console.log(`proxying /api + /api/ws → ${UPSTREAM.host}:${UPSTREAM.port} (cookie: ${cookieHeader() ? 'found' : 'MISSING'})`);
});
