#!/usr/bin/env node
'use strict';
// Seeds the mock store with a realistically busy synthetic company (no real
// names, pay or customers): 3 office users, 10 field workers, 16 jobs with
// areas and tasks, ~19 weeks of daily hours (~870 day files, like production's
// 868), mostly approved. Jobs and one recent day per worker are created through
// the REAL api handlers so shapes are real; history is cloned from those.
// usage: node seed.js <appRoot> <frontUrl>   (mock latency must be 0)
const path = require('path');
const ROOT = path.resolve(process.argv[2]);
const FRONT = process.argv[3];
const MOCK = `http://127.0.0.1:${process.env.MOCK_BLOB_PORT || 4460}`;
const req = (m) => require(require.resolve(m, { paths: [ROOT] }));
const bcrypt = req('bcryptjs');
const { signSession } = require(path.join(ROOT, 'api/_lib/auth.js'));

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
async function put(key, doc) {
  const r = await fetch(`${MOCK}/${key.split('/').map(encodeURIComponent).join('/')}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(doc) });
  if (!r.ok) throw new Error(`put ${key} ${r.status}`);
}
async function get(key) {
  const r = await fetch(`${MOCK}/store/${key}`);
  return r.ok ? r.json() : null;
}
const cookieFor = (u) => `buhl_session=${signSession({ userId: u.id, username: u.username, role: u.role, name: u.name, exp: Date.now() + 30 * 864e5 })}`;
async function api(user, method, url, body) {
  const r = await fetch(FRONT + url, { method, headers: { cookie: cookieFor(user), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = text; }
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${text.slice(0, 300)}`);
  return j;
}

(async () => {
  await fetch(`${MOCK}/__clear`);
  await fetch(`${MOCK}/__config`, { method: 'POST', body: JSON.stringify({ listBaseMs: 0, listPerEntryMs: 0, putMs: 0, getMs: 0, headMs: 0, delMs: 0 }) });
  const hash = await bcrypt.hash('pass1234', 4);
  const mk = (id, username, name, role) => ({ id, username, name, role, passwordHash: hash, assignedJobIds: [], createdAt: '2026-07-20T00:00:00.000Z' });
  const office = [mk('u_admin', 'ada@example.test', 'Ada Admin', 'admin'), mk('u_office', 'olive@example.test', 'Olive Office', 'office')];
  const field = [
    mk('u_lh1', 'lee@example.test', 'Lee Lead', 'leadingHand'),
    mk('u_e1', 'jo@example.test', 'Jo Sparks', 'electrician'),
    mk('u_e2', 'sam@example.test', 'Sam Volt', 'electrician'),
    mk('u_e3', 'kim@example.test', 'Kim Watt', 'electrician'),
    mk('u_e4', 'pat@example.test', 'Pat Ohm', 'electrician'),
    mk('u_a1', 'max@example.test', 'Max Amp', 'apprentice'),
    mk('u_a2', 'ash@example.test', 'Ash Fuse', 'apprentice'),
    mk('u_a3', 'ray@example.test', 'Ray Coil', 'apprentice'),
    mk('u_l1', 'bo@example.test', 'Bo Cable', 'labourer'),
    mk('u_e5', 'gus@example.test', 'Gus Relay', 'electrician'),
  ];
  await put('users.json', { users: [...office, ...field] });
  await put('flags.json', { flags: { admin_job_field_view: true, xero_connection: false, xero_payroll_export: false, itp_simple: true, signup_link: true, job_materials_spend: true, invoice_capture: false, receipt_capture: false, workshop_stock: false, job_purchases: true, customer_invoices: false } });
  const admin = office[0];

  // ── jobs through the real create path ──
  const rooms = ['Kitchen', 'Lounge', 'Bed 1', 'Bed 2', 'Bathroom', 'Laundry', 'Garage', 'Hall', 'Office', 'Plant room', 'Comms room', 'Corridor'];
  const rough = ['Run cable', 'Mount boxes', 'Conduit', 'Label circuits', 'Cable tray', 'Earth bond'];
  const fit = ['Fit GPOs', 'Fit switches', 'Fit lights', 'Terminate board', 'Test circuits', 'Fit data points'];
  const jobs = [];
  for (let i = 0; i < 16; i++) {
    const big = i < 4;
    const nGroups = big ? 4 : 2;
    const perGroup = big ? 9 : 4;
    const areaGroups = Array.from({ length: nGroups }, (_, g) => ({ name: `Level ${g + 1}`, areas: Array.from({ length: perGroup }, (_, a) => ({ name: `${rooms[(a + g) % rooms.length]} ${g + 1}.${a + 1}` })) }));
    const out = await api(admin, 'POST', '/api/jobs', {
      name: `Perf Job ${String(i + 1).padStart(2, '0')} ${big ? 'Tower' : 'House'}`,
      status: 'active',
      areaGroups,
      roughInTasks: rough.map((name) => ({ name })),
      fitOffTasks: fit.map((name) => ({ name })),
    });
    jobs.push(out.job || out);
  }
  const jobIds = jobs.map((j) => j.id);
  // everyone is on a handful of jobs
  const usersDoc = await get('users.json');
  usersDoc.users.forEach((u, idx) => { if (idx >= 2) u.assignedJobIds = jobIds.filter((_, j) => (j + idx) % 3 !== 0).slice(0, 8); });
  await put('users.json', usersDoc);

  // ── one real day per worker (yesterday-ish weekday), then clone history ──
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const recent = new Date(today); do recent.setDate(recent.getDate() - 1); while (recent.getDay() === 0 || recent.getDay() === 6);
  const fieldNow = usersDoc.users.slice(2);
  let files = 0;
  for (const w of fieldNow) {
    const jid = w.assignedJobIds[0];
    await api(w, 'POST', '/api/time-entries', { date: iso(recent), totalHours: 7.6, ordinaryHours: 7.6, overtimeHours: 0, breakMinutes: 30, allocations: [{ jobId: jid, hours: 7.6 }], status: 'submitted' });
    const template = await get(`users/${w.id}/time-entries/${iso(recent)}.json`);
    if (!template) throw new Error('no template entry for ' + w.id);
    files++;
    const start = new Date('2026-08-03T00:00:00');
    let n = 0;
    for (let d = new Date(start); d < recent; d.setDate(d.getDate() + 1)) {
      if (d.getDay() === 0 || d.getDay() === 6) continue;
      n++;
      if ((n + w.id.length * 7) % 23 === 0) continue; // the odd missed day
      const ageDays = (today - d) / 864e5;
      const ot = n % 6 === 0 ? 1.5 : 0;
      const j1 = w.assignedJobIds[n % w.assignedJobIds.length];
      const j2 = w.assignedJobIds[(n + 3) % w.assignedJobIds.length];
      const split = n % 4 === 0 && j1 !== j2;
      const total = 7.6 + ot;
      const stamp = new Date(d.getTime() + 17 * 36e5).toISOString();
      const e = JSON.parse(JSON.stringify(template));
      Object.assign(e, {
        id: `seed${w.id}${iso(d).replace(/-/g, '')}`,
        date: iso(d),
        totalHours: total, ordinaryHours: 7.6, overtimeHours: ot,
        allocations: split ? [{ ...template.allocations[0], jobId: j1, hours: 4 }, { ...template.allocations[0], jobId: j2, hours: total - 4 }] : [{ ...template.allocations[0], jobId: j1, hours: total }],
        status: ageDays > 9 ? 'approved' : 'submitted',
        createdAt: stamp, updatedAt: stamp, submittedAt: stamp,
      });
      if (e.status === 'approved') Object.assign(e, { approvedAt: new Date(d.getTime() + 40 * 36e5).toISOString(), approvedBy: admin.id, approvedByName: admin.name });
      await put(`users/${w.id}/time-entries/${e.date}.json`, e);
      files++;
    }
  }
  // Settings files production already has (checked read-only, Dec 2026). Without
  // them every page pays a slow "is it really missing?" listing that production
  // does not pay, and the baseline would look worse than it is.
  await put('employees.json', { employees: [] });
  await put('job-types.json', { jobTypes: [] });
  await put('invites.json', { invites: [] });
  await put('leave-requests.json', { requests: [] });
  await put('workforce/cost-rates.json', { rates: [] });
  await put('timesheet-email-settings.json', { recipients: [] });
  // back-date every blob so nothing looks "just written" to freshness guards
  const keys = await (await fetch(`${MOCK}/__keys`)).json();
  for (const k of keys) await fetch(`${MOCK}/__touch?key=${encodeURIComponent(k)}&at=${Date.now() - 3 * 3600e3}`);
  await fetch(`${MOCK}/__save`);
  console.log(JSON.stringify({ jobs: jobIds.length, dayFiles: files, blobs: keys.length, cookies: { admin: cookieFor(office[0]), office: cookieFor(office[1]), field: cookieFor(fieldNow[1]), lh: cookieFor(fieldNow[0]) }, jobIds }, null, 1));
})().catch((e) => { console.error(e); process.exit(1); });
