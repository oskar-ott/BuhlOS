#!/usr/bin/env node
'use strict';
// Front door for a controlled test stack: serves <root>/api/**.js (the legacy
// Vercel functions) with a Vercel-shaped req/res, proxies everything else to
// `next start`. usage: node front.js <appRoot> <frontPort> <nextPort>
const http = require('http');
const path = require('path');
const fs = require('fs');
// Test double for the request context Vercel's Node runtime publishes (the
// door @vercel/functions' waitUntil uses). Here waitUntil just lets the promise
// run to completion — the process stays up, which is what the platform promises.
// Set HARNESS_NO_WAITUNTIL=1 to exercise the "no context" fallback instead.
if (!process.env.HARNESS_NO_WAITUNTIL) {
  globalThis[Symbol.for('@vercel/request-context')] = {
    get: () => ({ waitUntil: (p) => { Promise.resolve(p).catch(() => {}); } }),
  };
}
const cookie = require(require.resolve('cookie', { paths: [process.argv[2]] }));

const ROOT = path.resolve(process.argv[2]);
const PORT = Number(process.argv[3]);
const NEXT_PORT = Number(process.argv[4]);
const API_DELAY_MS = Number(process.env.API_INVOKE_DELAY_MS || 0); // models function routing overhead

function handlerFile(pathname) {
  const rel = pathname.replace(/^\/api\//, '').replace(/\/+$/, '');
  if (!rel || rel.includes('..') || rel.startsWith('_lib')) return null;
  const f = path.join(ROOT, 'api', rel + '.js');
  return fs.existsSync(f) ? f : null;
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
function proxy(req, res) {
  const p = http.request({ host: '127.0.0.1', port: NEXT_PORT, path: req.url, method: req.method, headers: { ...req.headers, 'x-forwarded-host': req.headers.host, 'x-forwarded-proto': 'http' } }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  p.on('error', (e) => { res.writeHead(502); res.end(String(e)); });
  req.pipe(p);
}

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const file = u.pathname.startsWith('/api/') ? handlerFile(u.pathname) : null;
    if (!file) return proxy(req, res);
    const started = Date.now();
    try {
      const raw = await readBody(req);
      const q = {};
      for (const [k, v] of u.searchParams) q[k] = Object.prototype.hasOwnProperty.call(q, k) ? [].concat(q[k], v) : v;
      req.query = q;
      req.cookies = cookie.parse(req.headers.cookie || '');
      const ct = String(req.headers['content-type'] || '');
      if (raw.length && ct.includes('application/json')) { try { req.body = JSON.parse(raw.toString('utf8')); } catch { req.body = undefined; } }
      else if (raw.length && ct.startsWith('text/')) req.body = raw.toString('utf8');
      else req.body = raw.length ? raw : undefined;
      res.status = (c) => { res.statusCode = c; return res; };
      res.json = (b) => { if (!res.getHeader('content-type')) res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)); return res; };
      res.send = (b) => { if (b !== null && typeof b === 'object' && !Buffer.isBuffer(b)) return res.json(b); res.end(b == null ? '' : b); return res; };
      res.redirect = (a, b) => { const [code, loc] = typeof a === 'number' ? [a, b] : [307, a]; res.statusCode = code; res.setHeader('location', loc); res.end(); return res; };
      res.on('finish', () => console.log(`[api] ${req.method} ${u.pathname} ${res.statusCode} ${Date.now() - started}ms`));
      if (API_DELAY_MS) await new Promise((r) => setTimeout(r, API_DELAY_MS));
      const mod = require(file);
      const handler = typeof mod === 'function' ? mod : mod.default || mod.handler;
      await handler(req, res);
    } catch (e) {
      console.error('[api] handler threw', u.pathname, e);
      if (!res.headersSent) { res.statusCode = 500; res.end(JSON.stringify({ error: 'harness: handler threw' })); }
    }
  })
  .listen(PORT, () => console.log(`[front] :${PORT} api=${ROOT}/api next=:${NEXT_PORT}`));
