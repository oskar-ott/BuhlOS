#!/usr/bin/env node
'use strict';
// One controlled test stack: mock store + `next start` (production build) + API front door.
// usage: node stack.js <appRoot> <frontPort> <nextPort> <mockPort> <snapshotFile>
const { spawn } = require('child_process');
const path = require('path');
const [appRoot, frontPort, nextPort, mockPort, snapshot] = process.argv.slice(2);
const here = __dirname;
const env = { ...process.env };
for (const k of Object.keys(env)) if (/^(SUPABASE_|FLAG_|XERO_|RESEND_|VAPID_|ANTHROPIC_|BLOB_PUBLIC_HOST|CRON_SECRET)/.test(k)) delete env[k];
Object.assign(env, {
  NODE_ENV: 'production',
  // production's env switches (names/values from the project's env file; Supabase read flags can't be mirrored without a database)
  FLAG_PHIL_SHARPENED: '1', FLAG_PHIL_JOBS_SUMMARY_READ: 'true', FLAG_PHIL_JOB_ROOMS: '1',
  SESSION_SECRET: 'perf-harness-secret-0123456789',
  BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_perfmock_harness',
  VERCEL_BLOB_API_URL: `http://127.0.0.1:${mockPort}`,
  VERCEL_BLOB_RETRIES: '0',
  MOCK_BLOB_PORT: String(mockPort),
  MOCK_BLOB_SNAPSHOT: snapshot || '',
  NODE_OPTIONS: `--require ${path.join(here, 'fetch-shim.js')}`,
});
const kids = [];
function run(name, cmd, args, cwd, extraEnv) {
  const p = spawn(cmd, args, { cwd, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = (d) => process.stdout.write(String(d).split('\n').filter(Boolean).map((l) => `[${name}] ${l}\n`).join(''));
  p.stdout.on('data', tag);
  p.stderr.on('data', tag);
  p.on('exit', (c) => { console.log(`[${name}] exited ${c}`); process.exit(1); });
  kids.push(p);
}
run('mock', process.execPath, [path.join(here, 'mock-blob.js')], here, { NODE_OPTIONS: '' });
run('next', process.execPath, [path.join(appRoot, 'node_modules/next/dist/bin/next'), 'start', '-p', String(nextPort)], appRoot);
run('front', process.execPath, [path.join(here, 'front.js'), appRoot, String(frontPort), String(nextPort)], appRoot);
const stop = () => { kids.forEach((k) => k.kill()); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
