# Load-time test stack

A way to measure how long BuhlOS screens take, on a laptop, without touching
production. Used for `docs/performance/load-time-plan-2026-12.md`.

Everything here is **simulated**: a production build of the app (`next start`),
the real `api/*.js` handlers, and a stand-in for the file store that answers
with production-like delays (taken from production's own `[perf]` log lines in
December 2026: a listing ~1.1 s + 1 ms per file, a write ~1.4 s, a download
~45 ms). Data is synthetic — invented workers, jobs and hours. Numbers from
this stack show whether a change helps and by roughly how much; they are not
production measurements.

Not covered: Postgres reads (production serves some hours and job reads from
Postgres behind flags), real devices, real mobile networks, Vercel cold starts.

## Run it

From the repo root, after `npm ci` and `npx next build`:

```bash
node scripts/perf/stack.js "$PWD" 3410 3412 4461 scripts/perf/store-base.json
```

In another terminal, seed once (creates `store-base.json` and `seed-out.json`,
which holds signed test sessions for the harness's own secret):

```bash
MOCK_BLOB_PORT=4461 node scripts/perf/seed.js "$PWD" http://localhost:3410 > scripts/perf/seed-out.json
```

Then:

```bash
# browser journeys: <front> <mockPort> <label> <runs> <office|field> <desktop|mobile>
node scripts/perf/journeys.js http://localhost:3410 4461 new 5 field mobile
node scripts/perf/journeys.js http://localhost:3410 4461 new 5 office desktop

# server time + store calls per page: <front> <mockPort> <role> <runs> <gapMs> <paths…>
node scripts/perf/measure-server.js http://localhost:3410 4461 admin 5 6000 /command-centre /v2/jobs /hours/weekly

# save → office sees it, approve → queue updates, roles, failed save + retry
node scripts/perf/functional.js http://localhost:3410 4461
```

To compare two revisions, build each in its own checkout, run a stack for each
on its own ports with the label `base` and `new`, then `node scripts/perf/compare.js`
from this folder.

## What the journeys time

- **usable** — the thing the person came for is visible and no loading
  placeholder is left in the page body.
- **settled** — usable, and no network request for half a second.
- Saving hours: tap → the button reacts, and tap → the "saved" panel (shown
  only after the server has confirmed the write).

Profiles: `desktop` = office broadband (40 ms, 10 Mbps); `mobile` = a mid-range
phone on site (4× CPU slowdown, 150 ms, 1.6 Mbps down / 750 kbps up). Each run
starts from the same store after a 31 s pause, so the app's own short-lived
caches have lapsed; steps inside a run are 6 s apart, like a person moving
between screens.

## Files

| File | What it is |
|---|---|
| `stack.js` | starts the three processes below with production's env switches |
| `mock-blob.js` | stand-in file store with configurable delays and a call log |
| `fetch-shim.js` | points the app's store host at the stand-in |
| `front.js` | serves `api/*.js` the way Vercel does, passes the rest to Next; includes a stand-in for the platform's "keep running after the answer" hook |
| `seed.js` | builds the synthetic company through the real handlers |
| `journeys.js`, `measure-server.js`, `functional.js`, `compare.js` | the measurements |
