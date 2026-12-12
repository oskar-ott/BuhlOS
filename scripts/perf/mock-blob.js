#!/usr/bin/env node
'use strict';
// Mock Vercel Blob for controlled performance tests. In-memory store, the SDK's
// v7 wire shapes (list / put / head / delete) on the API port, plus the public
// "CDN" GET path. Latencies are modelled on production runtime logs
// (list users/ 1.4-2.5 s for 868 files; put ~1.4 s; one CDN GET tens of ms,
// 868 concurrent GETs 0.7-2.8 s).
const http = require('http');
const fs = require('fs');

const PORT = Number(process.env.MOCK_BLOB_PORT || 4460);
const PUBLIC_HOST = 'perfmock.public.blob.vercel-storage.com';
const SNAPSHOT = process.env.MOCK_BLOB_SNAPSHOT || '';

const store = new Map(); // pathname -> { body: Buffer, contentType, uploadedAt }
let cfg = { listBaseMs: 1100, listPerEntryMs: 1, putMs: 1400, getMs: 45, headMs: 300, delMs: 400, jitter: 0.25, getConcurrency: 64 };
let log = []; // { t, op, key }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jit = (ms) => (ms <= 0 ? 0 : Math.round(ms * (1 + (Math.random() * 2 - 1) * cfg.jitter)));
const urlOf = (p) => `https://${PUBLIC_HOST}/${p.split('/').map(encodeURIComponent).join('/')}`;
const rec = (op, key) => log.push({ t: Date.now(), op, key });

// CDN GET concurrency gate
let active = 0;
const waiters = [];
async function gate() {
  if (active >= cfg.getConcurrency) await new Promise((r) => waiters.push(r));
  active++;
}
function ungate() {
  active--;
  const w = waiters.shift();
  if (w) w();
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(s);
}
function meta(p) {
  const b = store.get(p);
  return { url: urlOf(p), downloadUrl: urlOf(p) + '?download=1', pathname: p, size: b.body.length, uploadedAt: new Date(b.uploadedAt).toISOString(), contentType: b.contentType, contentDisposition: 'inline', cacheControl: 'public, max-age=31536000' };
}

function save() {
  if (!SNAPSHOT) return;
  const o = {};
  for (const [k, v] of store) o[k] = { b: v.body.toString('base64'), c: v.contentType, u: v.uploadedAt };
  fs.writeFileSync(SNAPSHOT, JSON.stringify(o));
}
function load(file) {
  store.clear();
  const o = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const k of Object.keys(o)) store.set(k, { body: Buffer.from(o[k].b, 'base64'), contentType: o[k].c, uploadedAt: o[k].u });
}
if (SNAPSHOT && fs.existsSync(SNAPSHOT)) load(SNAPSHOT);

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    try {
      // ── harness control ──
      if (u.pathname === '/__config') {
        if (req.method === 'POST') cfg = { ...cfg, ...JSON.parse((await readBody(req)).toString() || '{}') };
        return json(res, 200, cfg);
      }
      if (u.pathname === '/__log') {
        const out = log;
        if (u.searchParams.get('reset')) log = [];
        return json(res, 200, out);
      }
      if (u.pathname === '/__save') { save(); return json(res, 200, { saved: store.size }); }
      if (u.pathname === '/__load') { load(u.searchParams.get('file') || SNAPSHOT); return json(res, 200, { loaded: store.size }); }
      if (u.pathname === '/__clear') { store.clear(); log = []; return json(res, 200, { ok: true }); }
      if (u.pathname === '/__keys') return json(res, 200, [...store.keys()].sort());
      if (u.pathname === '/__touch') { // re-stamp a blob as uploaded now / at ?at=
        const b = store.get(u.searchParams.get('key'));
        if (b) b.uploadedAt = Number(u.searchParams.get('at')) || Date.now();
        return json(res, 200, { ok: !!b });
      }

      // ── public CDN path ──
      if (u.pathname.startsWith('/store/')) {
        const p = decodeURIComponent(u.pathname.slice('/store/'.length));
        rec('get', p);
        await gate();
        try { await sleep(jit(cfg.getMs)); } finally { ungate(); }
        const b = store.get(p);
        if (!b) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Blob not found'); }
        res.writeHead(200, { 'content-type': b.contentType || 'application/octet-stream', 'content-length': b.body.length });
        return res.end(b.body);
      }

      // ── SDK API ──
      if (req.method === 'POST' && u.pathname === '/delete') {
        const { urls } = JSON.parse((await readBody(req)).toString());
        await sleep(jit(cfg.delMs));
        for (const x of urls) {
          const p = decodeURIComponent(new URL(x).pathname.slice(1));
          rec('del', p);
          store.delete(p);
        }
        return json(res, 200, {});
      }
      if (req.method === 'PUT') {
        const p = decodeURIComponent(u.pathname.slice(1));
        const body = await readBody(req);
        rec('put', p);
        await sleep(jit(cfg.putMs));
        store.set(p, { body, contentType: req.headers['x-content-type'] || req.headers['content-type'] || 'application/octet-stream', uploadedAt: Date.now() });
        const m = meta(p);
        return json(res, 200, { url: m.url, downloadUrl: m.downloadUrl, pathname: p, contentType: m.contentType, contentDisposition: m.contentDisposition });
      }
      if (req.method === 'GET' && u.pathname === '/') {
        if (u.searchParams.has('url')) {
          const p = decodeURIComponent(new URL(u.searchParams.get('url')).pathname.slice(1));
          rec('head', p);
          await sleep(jit(cfg.headMs));
          if (!store.has(p)) return json(res, 404, { error: { code: 'not_found', message: 'The requested blob does not exist' } });
          return json(res, 200, meta(p));
        }
        const prefix = u.searchParams.get('prefix') || '';
        const limit = Number(u.searchParams.get('limit') || 1000);
        const cursor = u.searchParams.get('cursor') || '';
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
        const start = cursor ? keys.findIndex((k) => k > cursor) : 0;
        const page = start < 0 ? [] : keys.slice(start, start + limit);
        const hasMore = start >= 0 && start + limit < keys.length;
        rec('list', prefix);
        await sleep(jit(cfg.listBaseMs + cfg.listPerEntryMs * page.length));
        return json(res, 200, { blobs: page.map(meta), cursor: hasMore ? page[page.length - 1] : undefined, hasMore });
      }
      json(res, 400, { error: { code: 'bad_request', message: `${req.method} ${req.url}` } });
    } catch (e) {
      json(res, 500, { error: { code: 'unknown_error', message: String(e && e.stack) } });
    }
  })
  .listen(PORT, '127.0.0.1', () => console.log(`[mock-blob] :${PORT} (${store.size} blobs)`));
