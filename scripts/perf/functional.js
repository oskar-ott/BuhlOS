#!/usr/bin/env node
'use strict';
// Functional checks on the test stack (synthetic data only).
// usage: node functional.js <frontUrl> <mockPort>
const path = require('path'); const fs = require('fs');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd()] })); // run from the repo root
const [front, mockPort] = process.argv.slice(2);
const MOCK = `http://127.0.0.1:${mockPort}`;
const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed-out.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date());
const api = (p, cookie, init = {}) => fetch(front + p, { redirect: 'manual', ...init, headers: { ...(init.headers || {}), ...(cookie ? { cookie } : {}), ...(init.body ? { 'content-type': 'application/json' } : {}) } });
const pageHtml = async (p, cookie) => { const r = await api(p, cookie); return { status: r.status, html: r.status === 200 ? await r.text() : '' }; };

(async () => {
  await fetch(`${MOCK}/__load?file=${encodeURIComponent(path.join(__dirname, 'store-base.json'))}`);
  await fetch(`${MOCK}/__config`, { method: 'POST', body: JSON.stringify({ listBaseMs: 1100, listPerEntryMs: 1, putMs: 1400, getMs: 45, headMs: 300, delMs: 400 }) });
  await sleep(31000);
  const { admin, field, lh } = seed.cookies;

  // 0. the office has the approvals screen open (so the page process holds a recent listing)
  const before = await pageHtml('/hours/approvals', admin);
  check('office approvals page renders', before.status === 200 && before.html.length > 1000);

  // 1. worker submits today's hours through the API function process
  const t0 = Date.now();
  const save = await api('/api/time-entries', field, { method: 'POST', body: JSON.stringify({ date: today, totalHours: 4, ordinaryHours: 4, overtimeHours: 0, status: 'submitted', allocations: [{ jobId: 'perf-job-02-tower', hours: 4 }] }) });
  const saveMs = Date.now() - t0;
  const saved = await save.json().catch(() => ({}));
  const entryId = saved.entry && saved.entry.id;
  check('worker save answers 201 with the entry', save.status === 201 && !!entryId, `${saveMs} ms`);
  const marker = (save.headers.get('set-cookie') || '').match(/buhl_hw=\d+/);
  check('save response carries the just-saved marker', !!marker);
  const stored = await fetch(`${MOCK}/store/users/u_e1/time-entries/${today}.json`).then((r) => r.json()).catch(() => null);
  check('day file is in the store when the save has answered', stored && stored.id === entryId && stored.status === 'submitted');

  // 2. worker sees their own day straight away (API + page)
  const mine = await api(`/api/time-entries?fromDate=${today}&toDate=${today}`, field).then((r) => r.json());
  check('worker reads their saved day back', (mine.entries || []).some((e) => e.id === entryId));

  // 3. audit rows written after the answer
  const ym = today.slice(0, 7);
  let auditOk = false, journalOk = false, waited = 0;
  for (; waited < 15000 && !(auditOk && journalOk); waited += 500) {
    const keys = await fetch(`${MOCK}/__keys`).then((r) => r.json()).catch(() => []);
    const list = Array.isArray(keys) ? keys : keys.keys || [];
    const auditKey = list.find((k) => k.startsWith('users/u_e1/time-entries-audit/') && k.includes(ym.replace('-', '')) ) || list.find((k) => k.startsWith('users/u_e1/time-entries-audit/'));
    if (auditKey) { const a = await fetch(`${MOCK}/store/${auditKey}`).then((r) => r.json()).catch(() => []); auditOk = JSON.stringify(a).includes(entryId); }
    for (const k of list.filter((k) => /audit-log|audit\//.test(k) && !k.startsWith('users/'))) {
      const j = await fetch(`${MOCK}/store/${k}`).then((r) => r.text()).catch(() => '');
      if (j.includes(entryId) && j.includes('hours.submitted')) journalOk = true;
    }
    if (!(auditOk && journalOk)) await sleep(500);
  }
  check("worker's audit trail has the submit row", auditOk, `seen ${waited} ms after the answer`);
  check('audit journal has hours.submitted', journalOk);

  // 4. office (another browser, no marker) sees the new day — how long after?
  let lag = -1; const tSee = Date.now();
  for (let i = 0; i < 45; i++) {
    const q = await api('/api/time-entries?scope=approver&status=submitted', admin).then((r) => r.json());
    const viaApi = (q.entries || []).some((e) => e.id === entryId);
    const pg = await pageHtml('/hours/approvals', admin);
    if (pg.html.includes(entryId)) { lag = Date.now() - tSee; check('office approvals page (page process) shows the new day', true, `${Math.round(lag / 1000)} s after the save; API process saw it: ${viaApi}`); break; }
    await sleep(1000);
  }
  if (lag < 0) check('office approvals page (page process) shows the new day', false, 'not within 45 s');
  check('office sees it within the 15 s display window (+ one render)', lag >= 0 && lag <= 19000);

  // 5. office approves → the office's own next page (with the marker) is fresh
  const appr = await api('/api/time-entries-approve', admin, { method: 'POST', body: JSON.stringify({ userId: 'u_e1', date: today }) });
  const apprBody = await appr.json().catch(() => ({}));
  check('approve answers 200', appr.status === 200, JSON.stringify(apprBody).slice(0, 80));
  const apprMarker = (appr.headers.get('set-cookie') || '').match(/buhl_hw=\d+/);
  check('approve response carries the marker', !!apprMarker);
  const withMarker = await pageHtml('/hours/approvals', `${admin}; ${apprMarker ? apprMarker[0] : ''}`);
  check('approver\'s next approvals page no longer lists the day (marker → fresh listing)', withMarker.status === 200 && !withMarker.html.includes(entryId));
  const storedAfter = await fetch(`${MOCK}/store/users/u_e1/time-entries/${today}.json`).then((r) => r.json());
  check('stored day is approved', storedAfter.status === 'approved');
  const workerAfter = await api(`/api/time-entries?fromDate=${today}&toDate=${today}`, field).then((r) => r.json());
  check('worker sees their day as approved', (workerAfter.entries || []).some((e) => e.id === entryId && e.status === 'approved'));
  const weekly = await pageHtml('/hours/weekly', `${admin}; ${apprMarker ? apprMarker[0] : ''}`);
  check('weekly approvals page renders after the approval', weekly.status === 200);

  // 6. roles with every cache warm
  const fieldApprover = await api('/api/time-entries?scope=approver', field);
  check('field worker is refused the approver queue (403)', fieldApprover.status === 403);
  const anon = await api('/api/time-entries?scope=approver', null);
  check('signed-out request is refused (401)', anon.status === 401);
  const fieldOffice = await api('/hours/approvals', field);
  check('field worker cannot open the office approvals page', fieldOffice.status >= 300 && fieldOffice.status < 400, `status ${fieldOffice.status} → ${fieldOffice.headers.get('location')}`);
  const anonOffice = await api('/command-centre', null);
  check('signed-out visitor is sent to sign-in', anonOffice.status >= 300 && anonOffice.status < 400, `${anonOffice.headers.get('location')}`);
  const lhMine = await api('/api/time-entries', lh).then((r) => r.json());
  check('account change: another user reads only their own days', (lhMine.entries || []).every((e) => e.userId !== 'u_e1') );
  const lhQueue = await api('/api/time-entries?scope=approver&status=submitted', lh).then((r) => r.json());
  const adminQueue = await api('/api/time-entries?scope=approver&status=submitted', admin).then((r) => r.json());
  check('leading hand gets the scoped queue, not the office one', (lhQueue.entries || []).length <= (adminQueue.entries || []).length, `lh ${(lhQueue.entries || []).length} / office ${(adminQueue.entries || []).length}`);

  // 7. browser: failed save shows no "saved", retry works; back navigation; slow connection
  await fetch(`${MOCK}/__load?file=${encodeURIComponent(path.join(__dirname, 'store-base.json'))}`);
  await sleep(31000);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const [n, v] = field.split('='); await ctx.addCookies([{ name: n, value: v, url: front }]);
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: 400e3 / 8, uploadThroughput: 400e3 / 8 }); // "slow 3G"
  await page.goto(front + '/phil/hours');
  await page.waitForSelector('[data-testid="hours-log-primary"]', { timeout: 60000 });
  check('slow connection (400 kbps, 400 ms): Hours screen becomes usable', true);
  let failed = 0;
  await page.route('**/api/time-entries**', (route) => { if (route.request().method() === 'POST' && failed === 0) { failed += 1; return route.abort('failed'); } return route.continue(); });
  await page.locator('[data-testid="hours-log-primary"]').click({ noWaitAfter: true });
  await sleep(6000);
  const savedShown = await page.locator('[data-testid="hours-panel-saved"]').count();
  const alertText = await page.locator('[role="alert"]').allInnerTexts().catch(() => []);
  check('failed save: "saved" is NOT shown', failed === 1 && savedShown === 0, `alert: ${JSON.stringify(alertText).slice(0, 120)}`);
  // The Hours screen offers the latest working day, which on a weekend is not
  // today — so look for any day file this worker gained since the store reset.
  const recentDays = Array.from({ length: 7 }, (_, i) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date(Date.now() - i * 86400000)));
  const browserPhaseStart = Date.now() - 45000;
  const savedSince = async () => {
    const out = [];
    for (const d of recentDays) {
      const e = await fetch(`${MOCK}/store/users/u_e1/time-entries/${d}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (e && e.submittedAt && Date.parse(e.submittedAt) >= browserPhaseStart) out.push(e);
    }
    return out;
  };
  check('failed save: nothing was written', (await savedSince()).length === 0);
  const btn = page.locator('[data-testid="hours-log-primary"]');
  if (await btn.count()) { await btn.click({ noWaitAfter: true }); }
  else { const retry = page.getByRole('button', { name: /try again|retry|save/i }).first(); await retry.click({ noWaitAfter: true }); }
  let retried = false;
  try { await page.waitForSelector('[data-testid="hours-panel-saved"]', { timeout: 60000 }); retried = true; } catch { /* */ }
  check('retry after the failure saves and shows "saved"', retried);
  const afterRetry = await savedSince();
  check('retry: exactly one day file was written, submitted', afterRetry.length === 1 && afterRetry[0].status === 'submitted', afterRetry.map((e) => e.date).join(','));
  await page.unroute('**/api/time-entries**');
  await page.locator('nav a[href="/phil/jobs"]').first().click({ noWaitAfter: true });
  await page.waitForSelector('[data-testid="phil-jobs-all"]', { timeout: 60000 });
  await page.goBack();
  await page.waitForSelector('[data-testid="hours-view"]', { timeout: 60000 });
  const backText = await page.locator('[data-testid="hours-view"]').innerText();
  check('browser Back to Hours shows the saved day (not the empty form)', /4\s*h|Submitted|Waiting|sent/i.test(backText), backText.replace(/\s+/g, ' ').slice(0, 140));
  await page.reload();
  await page.waitForSelector('[data-testid="hours-view"]', { timeout: 60000 });
  check('refresh Hours still shows the saved day', (await page.locator('[data-testid="hours-log-primary"]').count()) === 0 || /Submitted|Waiting|sent/i.test(await page.locator('[data-testid="hours-view"]').innerText()));
  await browser.close();

  const bad = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(__dirname, 'functional-out.json'), JSON.stringify(results, null, 1));
  console.log(`\n${results.length - bad.length}/${results.length} passed`);
  process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
