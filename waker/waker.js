// Waker: path-routing reverse proxy that starts CloudCLI containers on demand
// and stops them when idle. No dependencies.
//
// ROUTES (JSON): [{"prefix":"/eneli","container":"cloudcli-eneli","port":3001}, {"prefix":"","container":"cloudcli-silver","port":3001}]
// A request whose path is exactly the prefix or starts with prefix + "/" goes to that container,
// with the prefix stripped. Prefix "" is the catch-all.
//
// A container is stopped only when ALL hold:
//   - no open WebSocket through the waker,
//   - no request for IDLE_MINUTES,
//   - its /healthz/busy says busy=false (Claude's own turn registry, chat runs, background tasks).
// If the probe fails, the container is treated as busy.
// A pending scheduled message (nextScheduledAt) wakes the container shortly before it is due.

'use strict';
const http = require('http');
const net = require('net');

const PORT = parseInt(process.env.PORT || '8080', 10);
const IDLE_MS = parseFloat(process.env.IDLE_MINUTES || '15') * 60 * 1000;
const CHECK_MS = parseFloat(process.env.CHECK_SECONDS || '30') * 1000;
const START_TIMEOUT_MS = parseFloat(process.env.START_TIMEOUT_SECONDS || '90') * 1000;
const WAKE_EARLY_MS = 2 * 60 * 1000;
const DOCKER_SOCK = process.env.DOCKER_SOCK || '/var/run/docker.sock';
const ROUTES = JSON.parse(process.env.ROUTES || '[]')
  .map((r) => ({ prefix: (r.prefix || '').replace(/\/+$/, ''), container: r.container, port: r.port || 3001 }))
  .sort((a, b) => b.prefix.length - a.prefix.length);

if (!ROUTES.length) { console.error('ROUTES is empty'); process.exit(1); }

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---- per-container state ----
const state = new Map(); // container -> { lastActivity, openWs, starting: Promise|null, wakeTimer }
for (const r of ROUTES) state.set(r.container, { lastActivity: Date.now(), openWs: 0, starting: null, wakeTimer: null });

// ---- docker API over the unix socket ----
function docker(method, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: DOCKER_SOCK, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        let json = null;
        try { json = body ? JSON.parse(body) : null; } catch { /* plain text */ }
        resolve({ status: res.statusCode, json, body });
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('docker API timeout')));
    req.end();
  });
}

async function isRunning(container) {
  const r = await docker('GET', `/containers/${encodeURIComponent(container)}/json`);
  if (r.status === 404) throw new Error(`container ${container} not found`);
  return Boolean(r.json && r.json.State && r.json.State.Running);
}

function httpGet(host, port, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host, port, path, timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function waitHealthy(route) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const r = await httpGet(route.container, route.port, '/health', 3000);
      if (r.status === 200) return;
    } catch { /* not up yet */ }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`${route.container} did not become healthy in ${START_TIMEOUT_MS / 1000}s`);
}

function ensureRunning(route) {
  const st = state.get(route.container);
  if (st.starting) return st.starting;
  st.starting = (async () => {
    if (!(await isRunning(route.container))) {
      log(`starting ${route.container}`);
      const t0 = Date.now();
      const r = await docker('POST', `/containers/${encodeURIComponent(route.container)}/start`);
      if (r.status !== 204 && r.status !== 304) throw new Error(`start ${route.container}: ${r.status} ${r.body}`);
      await waitHealthy(route);
      log(`${route.container} ready in ${Date.now() - t0} ms`);
    }
    st.lastActivity = Date.now();
  })().finally(() => { st.starting = null; });
  return st.starting;
}

// Cached "is it running" so every request does not hit the docker API.
const runningCache = new Map(); // container -> expires timestamp
async function ready(route) {
  const until = runningCache.get(route.container) || 0;
  if (until > Date.now()) return;
  await ensureRunning(route);
  runningCache.set(route.container, Date.now() + 10000);
}

function pickRoute(url) {
  const path = url.split('?')[0];
  for (const r of ROUTES) {
    if (r.prefix === '') return { route: r, rest: url };
    if (path === r.prefix || path.startsWith(r.prefix + '/')) {
      let rest = url.slice(r.prefix.length);
      if (!rest.startsWith('/')) rest = '/' + rest;
      return { route: r, rest };
    }
  }
  return null;
}

// Bare "/eneli" -> "/eneli/" so relative URLs and <base> resolve under the prefix.
function needsSlashRedirect(url, route) {
  return route.prefix && url.split('?')[0] === route.prefix;
}

function sendError(res, code, msg) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(msg);
}

function forwardHeaders(req, route) {
  const h = { ...req.headers };
  h['x-forwarded-prefix'] = route.prefix || '';
  h['x-forwarded-host'] = req.headers['x-forwarded-host'] || req.headers.host || '';
  h['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';
  return h;
}

// ---- HTTP ----
const server = http.createServer(async (req, res) => {
  if (req.url === '/__waker/health') { res.end('ok'); return; }
  const picked = pickRoute(req.url);
  if (!picked) return sendError(res, 404, 'no route');
  const { route, rest } = picked;
  if (needsSlashRedirect(req.url, route)) {
    const q = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    res.writeHead(301, { Location: route.prefix + '/' + q });
    res.end();
    return;
  }
  // The busy probe is for the waker only.
  if (rest.split('?')[0] === '/healthz/busy') return sendError(res, 404, 'Not found');

  const st = state.get(route.container);
  st.lastActivity = Date.now();
  try {
    await ready(route);
  } catch (e) {
    log(`start failed for ${route.container}: ${e.message}`);
    runningCache.delete(route.container);
    return sendError(res, 503, 'Starting failed, try again');
  }
  const up = http.request({ host: route.container, port: route.port, method: req.method, path: rest, headers: forwardHeaders(req, route) }, (ur) => {
    res.writeHead(ur.statusCode, ur.statusMessage, ur.headers);
    ur.pipe(res);
    ur.on('data', () => { st.lastActivity = Date.now(); });
  });
  up.on('error', (e) => {
    runningCache.delete(route.container);
    log(`proxy error ${route.container} ${req.method} ${rest}: ${e.message}`);
    sendError(res, 502, 'Upstream error');
  });
  req.pipe(up);
});

// ---- WebSocket / upgrade ----
server.on('upgrade', async (req, sock, head) => {
  const picked = pickRoute(req.url);
  if (!picked) { sock.destroy(); return; }
  const { route, rest } = picked;
  const st = state.get(route.container);
  st.lastActivity = Date.now();
  try {
    await ready(route);
  } catch (e) {
    log(`start failed (ws) for ${route.container}: ${e.message}`);
    runningCache.delete(route.container);
    sock.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    return;
  }
  const upstream = net.connect(route.port, route.container, () => {
    const h = forwardHeaders(req, route);
    let raw = `${req.method} ${rest} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(h)) {
      for (const val of Array.isArray(v) ? v : [v]) raw += `${k}: ${val}\r\n`;
    }
    raw += '\r\n';
    upstream.write(raw);
    if (head && head.length) upstream.write(head);
    st.openWs++;
    let closed = false;
    const done = () => {
      if (closed) return;
      closed = true;
      st.openWs--;
      st.lastActivity = Date.now();
      sock.destroy();
      upstream.destroy();
    };
    upstream.on('data', () => { st.lastActivity = Date.now(); });
    sock.on('data', () => { st.lastActivity = Date.now(); });
    upstream.pipe(sock);
    sock.pipe(upstream);
    upstream.on('close', done);
    sock.on('close', done);
    upstream.on('error', done);
    sock.on('error', done);
  });
  upstream.on('error', (e) => {
    if (upstream.connecting) {
      runningCache.delete(route.container);
      log(`ws connect error ${route.container}: ${e.message}`);
      sock.destroy();
    }
  });
});

// ---- idle stop + scheduled wake ----
// Pending wake times survive a waker restart.
const fs = require('fs');
const WAKE_FILE = process.env.WAKE_FILE || '/data/wakes.json';
function loadWakes() { try { return JSON.parse(fs.readFileSync(WAKE_FILE, 'utf8')); } catch { return {}; } }
function saveWake(container, iso) {
  const w = loadWakes();
  if (iso) w[container] = iso; else delete w[container];
  try { fs.writeFileSync(WAKE_FILE, JSON.stringify(w)); } catch (e) { log(`cannot save ${WAKE_FILE}: ${e.message}`); }
}

function scheduleWake(route, iso) {
  saveWake(route.container, iso);
  const st = state.get(route.container);
  if (st.wakeTimer) { clearTimeout(st.wakeTimer); st.wakeTimer = null; }
  if (!iso) return;
  const at = Date.parse(iso) - WAKE_EARLY_MS;
  if (!Number.isFinite(at)) return;
  const delay = Math.max(0, at - Date.now());
  // setTimeout cap (~24.8 days); re-armed on the next check if longer.
  if (delay > 2 ** 31 - 1) return;
  st.wakeTimer = setTimeout(() => {
    st.wakeTimer = null;
    saveWake(route.container, null);
    log(`waking ${route.container} for scheduled message at ${iso}`);
    ensureRunning(route).catch((e) => log(`scheduled wake failed: ${e.message}`));
  }, delay);
  log(`${route.container}: wake scheduled for ${new Date(Date.now() + delay).toISOString()}`);
}

async function checkIdle() {
  for (const route of ROUTES) {
    const st = state.get(route.container);
    try {
      if (st.starting || st.openWs > 0) continue;
      if (Date.now() - st.lastActivity < IDLE_MS) continue;
      if (!(await isRunning(route.container))) continue;
      let probe;
      try {
        const r = await httpGet(route.container, route.port, '/healthz/busy', 5000);
        probe = JSON.parse(r.body);
        if (r.status !== 200) probe = { busy: true };
      } catch (e) {
        log(`${route.container}: busy probe failed (${e.message}), keeping it running`);
        continue;
      }
      if (probe.busy) {
        log(`${route.container}: idle but busy (runs=${probe.runs}, cliTurns=${probe.cliTurns}), keeping it running`);
        continue;
      }
      log(`stopping idle ${route.container} (no traffic for ${Math.round((Date.now() - st.lastActivity) / 60000)} min)`);
      runningCache.delete(route.container);
      const r = await docker('POST', `/containers/${encodeURIComponent(route.container)}/stop?t=20`);
      if (r.status !== 204 && r.status !== 304) log(`stop ${route.container}: ${r.status} ${r.body}`);
      scheduleWake(route, probe.nextScheduledAt);
    } catch (e) {
      log(`idle check ${route.container}: ${e.message}`);
    }
  }
}
setInterval(checkIdle, CHECK_MS);

const savedWakes = loadWakes();
for (const route of ROUTES) if (savedWakes[route.container]) scheduleWake(route, savedWakes[route.container]);

server.listen(PORT, () => {
  log(`waker on :${PORT}, idle ${IDLE_MS / 60000} min, routes: ${ROUTES.map((r) => `${r.prefix || '/'} -> ${r.container}:${r.port}`).join(', ')}`);
});
