#!/usr/bin/env node
'use strict';
// Server-side timing of a route on a test stack: time to first byte, time until
// the streamed response completes, and what the store was asked for.
// usage: node measure-server.js <frontUrl> <mockPort> <role> <runs> <gapMs> <path...>
const fs = require('fs');
const path = require('path');
const [front, mockPort, role, runsS, gapS, ...paths] = process.argv.slice(2);
const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed-out.json'), 'utf8'));
const cookie = seed.cookies[role];
const MOCK = `http://127.0.0.1:${mockPort}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

(async () => {
  await fetch(`${MOCK}/__config`, { method: 'POST', body: JSON.stringify({ listBaseMs: 1100, listPerEntryMs: 1, putMs: 1400, getMs: 45, headMs: 300, delMs: 400 }) });
  const out = [];
  for (const p of paths) {
    const rows = [];
    for (let i = 0; i < Number(runsS); i++) {
      await sleep(Number(gapS));
      await fetch(`${MOCK}/__log?reset=1`);
      const t0 = Date.now();
      const r = await fetch(front + p, { headers: { cookie }, redirect: 'manual' });
      const ttfb = Date.now() - t0;
      const body = await r.text();
      const total = Date.now() - t0;
      await sleep(300); // let trailing reads land in the log
      const log = await (await fetch(`${MOCK}/__log?reset=1`)).json();
      const by = {};
      for (const l of log) by[l.op] = (by[l.op] || 0) + 1;
      const listKeys = log.filter((l) => l.op === 'list').map((l) => l.key);
      rows.push({ status: r.status, ttfb, total, bytes: body.length, list: by.list || 0, get: by.get || 0, head: by.head || 0, put: by.put || 0, listKeys });
    }
    const o = { path: p, role, runs: rows.length, status: rows[0].status, ttfb_med: med(rows.map((r) => r.ttfb)), total_med: med(rows.map((r) => r.total)), total_min: Math.min(...rows.map((r) => r.total)), total_max: Math.max(...rows.map((r) => r.total)), kb: Math.round(rows[0].bytes / 1024), list: med(rows.map((r) => r.list)), get: med(rows.map((r) => r.get)), lists_first: rows[0].listKeys.join(' | ') };
    out.push(o);
    console.log(JSON.stringify(o));
  }
})();
