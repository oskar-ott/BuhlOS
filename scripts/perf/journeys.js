#!/usr/bin/env node
'use strict';
// Browser journeys on a test stack, timed from the user's action:
//   usable  = the thing the user came for is visible and the loading skeleton is gone
//   settled = usable AND no network request has been in flight for 500 ms
// usage: node journeys.js <frontUrl> <mockPort> <label> <runs> <journey> [profile]
//   journey: office | field     profile: desktop | mobile
const path = require('path');
const fs = require('fs');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd()] })); // run from the repo root
const [front, mockPort, label, runsS, journey, profileArg] = process.argv.slice(2);
const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed-out.json'), 'utf8'));
const MOCK = `http://127.0.0.1:${mockPort}`;
const SNAP = path.join(__dirname, 'store-base.json');
const profile = profileArg || (journey === 'field' ? 'mobile' : 'desktop');
const THINK_MS = Number(process.env.THINK_MS || 6000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PROFILES = {
  // office broadband
  desktop: { viewport: { width: 1440, height: 900 }, cpu: 1, net: { latency: 40, downloadThroughput: (10e6 / 8), uploadThroughput: (5e6 / 8) } },
  // mid-range phone on site: 4x CPU slowdown, "slow 4G" (150 ms RTT, 1.6 Mbps down, 750 kbps up)
  mobile: { viewport: { width: 390, height: 844 }, cpu: 4, net: { latency: 150, downloadThroughput: (1.6e6 / 8), uploadThroughput: (750e3 / 8) }, mobile: true },
};

async function resetStore() {
  await fetch(`${MOCK}/__load?file=${encodeURIComponent(SNAP)}`);
  await fetch(`${MOCK}/__config`, { method: 'POST', body: JSON.stringify({ listBaseMs: 1100, listPerEntryMs: 1, putMs: 1400, getMs: 45, headMs: 300, delMs: 400 }) });
}

async function run(runIdx, browser) {
  await resetStore();
  await sleep(31000); // let the app's own 5 s / 30 s instance caches lapse: every run starts from the same state
  const P = PROFILES[profile];
  const ctx = await browser.newContext({ viewport: P.viewport, isMobile: !!P.mobile, hasTouch: !!P.mobile, deviceScaleFactor: P.mobile ? 3 : 1 });
  const [n, v] = seed.cookies[journey === 'field' ? 'field' : 'admin'].split('=');
  await ctx.addCookies([{ name: n, value: v, url: front }]);
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, ...P.net });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: P.cpu });

  let inflight = 0, lastActivity = Date.now(), reqs = 0, bytes = 0;
  const live = new Set();
  cdp.on('Network.requestWillBeSent', (e) => { if (!live.has(e.requestId)) { live.add(e.requestId); inflight++; } reqs++; lastActivity = Date.now(); });
  const done = (e) => { if (live.delete(e.requestId)) inflight--; lastActivity = Date.now(); if (e.encodedDataLength) bytes += e.encodedDataLength; };
  cdp.on('Network.loadingFinished', done);
  cdp.on('Network.loadingFailed', done);

  async function settle(t0) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      if (inflight === 0 && Date.now() - lastActivity >= 500) return lastActivity - t0;
      await sleep(50);
    }
    return -1;
  }
  const results = [];
  async function step(name, action, usableSel, opts = {}) {
    await sleep(THINK_MS);
    reqs = 0; bytes = 0;
    const t0 = Date.now();
    lastActivity = t0;
    await action();
    let usable = -1;
    try {
      await page.waitForFunction(
        ([sel, gone]) => {
          const busy = document.querySelector('main [aria-busy="true"], [data-testid="section-skeleton"]');
          if (gone && busy) return false;
          // any visible match: pages render phone and desktop variants side by side, one hidden
          return [...document.querySelectorAll(sel)].some((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        },
        [usableSel, opts.ignoreBusy ? false : true],
        { timeout: 120000, polling: 50 },
      );
      usable = Date.now() - t0;
    } catch { /* stays -1 */ }
    const settled = opts.noSettle ? usable : await settle(t0);
    results.push({ step: name, usable, settled: Math.max(settled, usable), reqs, kb: Math.round(bytes / 1024) });
  }
  const click = (sel) => async () => { await page.locator(sel).first().click({ noWaitAfter: true }); };

  if (journey === 'office') {
    const nav = (href) => (profile === 'mobile' ? `nav a[href="${href}"]:visible, a[href="${href}"]:visible` : `aside a[href="${href}"], nav a[href="${href}"]`);
    await step('sign-in landing: open Command Centre (cold)', () => page.goto(front + '/command-centre', { waitUntil: 'commit' }), 'h2');
    await step('go to Jobs', click(nav('/v2/jobs')), '[data-testid="job-card-link"]');
    await step('open a job', click('a[data-testid="job-card-link"][href="/v2/jobs/perf-job-01-tower"]'), '[data-testid="job-verdict-chip"]');
    await step('back to Jobs (visited)', click(nav('/v2/jobs')), '[data-testid="job-card-link"]');
    await step('open another job', click('a[data-testid="job-card-link"][href="/v2/jobs/perf-job-05-house"]'), '[data-testid="job-verdict-chip"]');
    await step('open weekly approvals', click(profile === 'mobile' ? 'a[href="/hours/weekly"]:visible, a[href="/hours"]:visible' : nav('/hours')), '[data-testid="start-weekly-closeout"], [data-testid="wha-review-each"]');
    await step('browser Back to the job', () => page.goBack({ waitUntil: 'commit' }), '[data-testid="job-verdict-chip"]');
    await step('return to Command Centre (visited)', click(nav('/command-centre')), 'h2');
    await step('refresh weekly approvals', () => page.goto(front + '/hours/weekly', { waitUntil: 'commit' }), '[data-testid="start-weekly-closeout"], [data-testid="wha-review-each"]');
  } else {
    const tab = (href) => `nav a[href="${href}"]`;
    await step('open the app: Today (cold)', () => page.goto(front + '/phil/my-day', { waitUntil: 'commit' }), '[data-testid="phil-my-day-quick-grid"]');
    await step('tap Jobs', click(tab('/phil/jobs')), '[data-testid="phil-jobs-all"]');
    await step('tap a job', click('a[href="/phil/jobs/perf-job-02-tower"]'), 'a[href="#phil-job-capture"]');
    await step('back to Jobs (visited)', click('a[href="/phil/jobs"]'), '[data-testid="phil-jobs-all"]');
    await step('tap another job', click('a[href="/phil/jobs/perf-job-09-house"]'), 'a[href="#phil-job-capture"]');
    await step('tap Hours', click(tab('/phil/hours')), '[data-testid="hours-log-primary"]');
    // save: feedback = the button reacts; confirmed = the saved panel
    await sleep(THINK_MS);
    reqs = 0; bytes = 0;
    const t0 = Date.now();
    await page.locator('[data-testid="hours-log-primary"]').click({ noWaitAfter: true });
    let feedback = -1, confirmed = -1;
    try {
      await page.waitForFunction(() => { const b = document.querySelector('[data-testid="hours-log-primary"]'); return !b || b.disabled || b.getAttribute('aria-busy') === 'true' || !!document.querySelector('[data-testid="hours-panel-saved"]'); }, null, { timeout: 60000, polling: 16 });
      feedback = Date.now() - t0;
      await page.waitForSelector('[data-testid="hours-panel-saved"]', { timeout: 60000 });
      confirmed = Date.now() - t0;
    } catch { /* -1 */ }
    results.push({ step: 'submit today\'s hours (tap → feedback / confirmed)', usable: feedback, settled: confirmed, reqs, kb: Math.round(bytes / 1024) });
    await settle(Date.now());
    await step('return to Today (visited)', click(tab('/phil/my-day')), '[data-testid="phil-my-day-quick-grid"]');
    await step('refresh Hours', () => page.goto(front + '/phil/hours', { waitUntil: 'commit' }), '[data-testid="hours-view"]');
  }
  await ctx.close();
  return results;
}

(async () => {
  const browser = await chromium.launch();
  const all = [];
  for (let i = 0; i < Number(runsS); i++) {
    const r = await run(i, browser);
    all.push(r);
    console.error(`[${label} ${journey}/${profile}] run ${i + 1}: ` + r.map((s) => `${s.usable}/${s.settled}`).join(' '));
  }
  await browser.close();
  const med = (a) => { const s = a.filter((x) => x >= 0).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : -1; };
  const summary = all[0].map((s, i) => ({
    step: s.step,
    usable_med: med(all.map((r) => r[i].usable)), usable_min: Math.min(...all.map((r) => r[i].usable)), usable_max: Math.max(...all.map((r) => r[i].usable)),
    settled_med: med(all.map((r) => r[i].settled)), settled_max: Math.max(...all.map((r) => r[i].settled)),
    reqs: med(all.map((r) => r[i].reqs)), kb: med(all.map((r) => r[i].kb)),
  }));
  const out = { label, journey, profile, runs: all.length, thinkMs: THINK_MS, summary, raw: all };
  fs.writeFileSync(path.join(__dirname, `journeys-${label}-${journey}-${profile}.json`), JSON.stringify(out, null, 1));
  console.table(summary);
})().catch((e) => { console.error(e); process.exit(1); });
