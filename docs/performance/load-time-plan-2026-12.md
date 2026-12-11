# Load-time plan — December 2026

Owner report: BuhlOS "feels slow and often takes too long to fully load", office
and field. This is the audit, the plan and (appended as work lands) the results.
Revision audited: `main` @ `2e6998f3`, which is also the production deployment
(`dpl_Aq2UXkoV5ADG6TVrp4HytDA2Qo1r`, 2026-12-11).

Earlier passes this builds on: #961 (direct file URLs), #981 / #1096 (pages call
their own API in-process), #1113 / #1116 (one read wave, longer keep for settings
files). Those removed hops. What is left is the amount of storage work each view
does.

## 1. What users wait for

"Usable" = the thing the person came for is on screen and the grey loading
placeholder is gone. "Settled" = usable and nothing still loading.

| Journey | Usable means | Settled means |
|---|---|---|
| Office: open Today (Command Centre) | Needs-you list and this-week numbers shown | sidebar counts filled |
| Office: Jobs list | job cards shown, each can be opened | progress and contract figures filled |
| Office: open a job | job header and verdict shown | labour, money, materials and getting-paid cards filled |
| Office: weekly approvals | the week's board shown, days can be approved | — |
| Field: open the app (Today) | today's card and quick actions shown | calibrations card filled |
| Field: tap Jobs, tap a job | job screen with "Take a photo or add a note" shown | captures, ITPs, tags and who's-on-site filled |
| Field: submit today's hours | tap reacts (feedback) | saved panel shown **after the server confirmed the write** |
| Either: go back to a screen already visited | same as that screen | same |

## 2. Evidence

### 2.1 Production (read-only runtime logs, 4–11 Dec 2026, deployment above)

The app already prints `[perf]` lines. One office session on 11 Dec, 04:56–05:10 UTC:

| What | Observed (ms) | n |
|---|---|---|
| List the hours files (`users/`, 868 files, one page) | 1366–2489, typically ~2000 | 17 |
| Download all 868 files after listing | 717–2859 | 9 |
| Today: each of its hours reads, run together | 3117 / 4236 / 4324 / 4773 / 4988 | 1 view |
| Jobs list: stats read | 3026–4235 | 6 |
| Jobs list: second (full) read straight after | 562–1093 | 6 |
| Job page: job read | 1061–2013 | 3 |
| Job page: labour read | 3728–4478 | 3 |
| Weekly approvals: overview read | 3048 | 1 |
| Field hours page data | 484–1099 | 9 |

Error clusters in the same week:

- `readBlob: derived host unreachable … fetch failed` — **374 times**, all on the
  Today screen. Each one turns a ~50 ms read into a ~1.5 s listing.
- `too many open files` — 18 times on 7 Dec across Hours, People and Jobs pages.
- Both appear when one view starts thousands of downloads at once (see P2).

These are a handful of sessions, not percentiles. Vercel's speed metrics are not
available on this plan, and no real-device timings exist. Treat the table as
"this is what the server spent", not as a distribution.

### 2.2 Controlled stack (simulated — not production)

`next build` + `next start` of the revision, the real `api/*.js` handlers, and a
mock file store with delays taken from the logs above (list 1.1 s + 1 ms per
file, write 1.4 s, one download 45 ms, 64 downloads at a time). Synthetic
company: 12 people, 16 jobs, 900 daily hours files (production: 868). No
Postgres, so production's Postgres-backed reads are not exercised. Production's
env switches (`FLAG_PHIL_SHARPENED`, `FLAG_PHIL_JOBS_SUMMARY_READ`,
`FLAG_PHIL_JOB_ROOMS`) are on.

Server time for one page, caches lapsed, median of 3 (first pass; the full
5-run browser matrix is in section 6):

| Page | Total (ms) | Store listings | Store downloads |
|---|---|---|---|
| Today (Command Centre) | 4436 | 53 | 1064 |
| Jobs list | 2812 | 49 | 82 |
| Job page | 6733 | 7 | 909 |
| Weekly approvals | 4617 | 5 | 45 |
| Approvals queue | 2901 | 1 | 901 |
| Hours · today | 3859 | 5 | 998 |
| People | 1386 | 2 | 4 |

The stack reproduces production's numbers to within about 20%, so it is a fair
place to compare before and after.

Client JavaScript is not the problem: every route's first load is 140–195 kB
with 102 kB shared, and the first byte (the loading placeholder) arrives in
~30 ms. People are waiting on the server's reads.

## 3. Findings

Each: journey · evidence · cause · change · expected effect · risk · how it is checked.

### P1 — Every office hours read re-lists and re-downloads every hours file
- **Journeys:** Today, weekly approvals, approvals queue, Hours · today, job page
  (labour, money, getting paid), sidebar counts, field "on site today".
- **Evidence:** production list ~2 s + 868 downloads 0.7–2.9 s, repeated by each
  reader; stack: 900–1064 downloads per view.
- **Cause:** hours live as one file per worker per day. There is no index, and
  nothing is kept between requests, so each of ~9 readers lists the folder and
  downloads everything, then filters.
- **Change:** one shared reader (`api/_lib/time-entry-blobs.js`). A file's
  content is kept in memory against its upload time and size from the listing,
  and only when the content proves it is that version (the same stamp-and-size
  test payroll reads use). A view then downloads only files that changed.
  Readers that only display may also reuse a listing made in the last 30 s —
  except right after the same person saved something (P1b).
- **Expected:** per view, one listing and ~0–10 downloads instead of 900+; with
  a recent listing, none.
- **Risk:** showing something older than today. Guarded by P1b, by never
  keeping unproven content, and by leaving every decision read (approve, reject,
  edit, export, payroll, invoice lines, reminders) exactly as it is — those do
  not use the reuse window.
- **Check:** unit tests for the cache rules; store-call counts per page; the
  save-then-look flows in section 5.

### P1b — "I just saved, show me" must stay true
- **Change:** every hours write answers with a short-lived marker cookie. A read
  carrying a marker newer than the listing it would reuse lists afresh. A write
  on the same server instance also drops that instance's listing.
- **Check:** submit / approve / reject then reload, on two separate server
  processes (the stack's API process and page process).

### P2 — One view starts thousands of downloads at once
- **Evidence:** 374 "fetch failed" fallbacks and 18 "too many open files" in a week.
- **Cause:** `Promise.all` over every file, in several readers at once.
- **Change:** the shared reader downloads at most 24 at a time and shares
  in-flight downloads between readers.
- **Check:** peak concurrent downloads in the stack; production error counts
  after release (not verifiable before release).

### P3 — Job stats pay a slow "is it really missing?" check per optional file
- **Journeys:** Jobs list, Today, job page.
- **Evidence:** 49–53 listings per view in the stack; production stats read 3.0–4.2 s.
- **Cause:** each job reads five files; ITPs, RFIs, plans and the company-wide
  material requests file usually do not exist, and a missing file is confirmed
  with a ~1.2 s listing. The jobs summary also lists `jobs.json` to check a
  19.6 kB copy of a 23 kB file.
- **Change:** display-only stats take a "not found" answer from the file host
  directly (`readBlobIfPresent`, the read the field Hours screen already uses).
  The jobs summary keeps its design — the upload-time check is what makes a
  newly created job show at once — but handlers that ask at the same moment now
  share one check instead of each making their own.
- **Considered and dropped:** building the summary from `jobs.json` directly.
  It would save one listing per view, but it removes the guard that fixed the
  "new job missing from the list" incident (2026-10-02) and bets on
  `jobs.json` staying small.
- **Risk:** a first-ever ITP / RFI / plan may take a few seconds longer to show
  in a count while the file host still answers "not found". No write reads
  these.
- **Check:** listings per view → 0–2; same stats payload as before in tests.

### P4 — Pages call their own server over the network
- **Journeys:** field job page (5 calls), field Jobs list (1), approvals queue
  (1), Hours · today.
- **Cause:** #981 / #1096 moved most pages in-process; these were left.
- **Change:** run those handlers in-process too (same handler, same auth).
- **Check:** request log shows one function per view; page render tests.

### P5 — Job page waits in single file
- **Evidence:** 6.7 s in the stack; six flag reads one after another, then the
  job, then labour.
- **Change:** flags and job in one wave. Labour, money and getting-paid become
  cheap through P1.
- **Check:** job page usable/settled times.

### P6 — Saving hours waits for two audit notes after the save is already safe
- **Evidence:** stack: tap → confirmed 5.4 s on a phone; the day file is written
  ~2 s in, then two best-effort audit writes (~1.4 s each) are awaited.
- **Change:** answer as soon as the day file is confirmed written; finish the
  audit notes after the response through the platform's `waitUntil`
  (`api/_lib/after-response.js`). Where the platform offers no such hold the
  notes are awaited exactly as before — slower, never dropped. Audit appends
  for one worker now queue behind each other inside an instance, so a note
  written after the answer cannot collide with the next action's note. "Saved"
  still only shows after the server confirms the day file.
- **Risk:** an audit note could be lost if the platform kills the function
  mid-write — the same best-effort status it has today (failures are already
  swallowed). Whether the hold is available to these functions in production
  can only be confirmed after release (one log line per save would show it);
  if it is not, save time is simply unchanged.
- **Check:** save-confirm time; audit rows present afterwards; failed-save and
  retry flows.

### P7 — Sidebar counts download the whole approval queue to show a number
- **Change:** covered by P1 on the server; payload left as is (small at this
  size). No change planned beyond P1 unless measurements say otherwise.

### P8 — Returning to a visited screen renders it again from scratch
- **Evidence:** stack, phone: back to Jobs 2.4 s; back to Today 3.0 s.
- **Cause:** all pages are dynamic and nothing is reused on the device.
- **Change (after P1–P5 are measured):** decide whether a short client-side keep
  for visited screens is still worth its staleness risk once revisits are fast
  on the server. Default: do not add it.

### P9 — Field links fetch the destination twice
- **Cause:** `PhilOfflineLink` downloads the whole destination page again on tap
  to keep an offline copy, alongside the navigation itself.
- **Change:** fetch the offline copy four seconds after the tap instead of at
  the tap.
- **Check:** request log on a field tap; offline copy still stored.

### Not in this pass
- `/api/invoices` scheduled sweep hitting its 60 s limit (72 times). It runs on
  a timer, not in front of a person. Needs its own look.
- Moving hours to Postgres as the source of truth. Still the long-term fix; P1
  makes the wait go away without waiting for it.

## 4. Targets (controlled stack, median)

| Journey | Baseline | Target |
|---|---|---|
| Office: Today, server time | 4.4 s | ≤ 1.8 s after a pause; ≤ 0.6 s inside the reuse window |
| Office: Jobs list, server time | 2.8 s | ≤ 0.8 s |
| Office: job page, server time | 6.7 s | ≤ 2.5 s after a pause; ≤ 1.0 s inside the reuse window |
| Office: weekly approvals, server time | 4.6 s | ≤ 2.0 s after a pause; ≤ 0.8 s inside the reuse window |
| Field phone: tap a job → usable / settled | 5.4 / 7.0 s | ≤ 2.5 / 3.5 s |
| Field phone: submit hours → confirmed | 5.4 s | ≤ 3.5 s |
| Store downloads per office view | 900–1064 | ≤ 60 |

## 5. Must not change

- Sign-in, roles, flags, owner-only screens: no caching keyed by anything but
  the file itself; nothing per-user is shared.
- Hours, approvals, payroll batches, Xero mappings and exports: every read that
  a write or an export is decided on stays the verified read it is today.
- A save is only shown as saved after the server confirms the day file.
- Task identity, job projections, evidence: untouched.
- No database change. No migration.

## 6. Results

**What these numbers are.** Controlled testing only: a production build of
each revision on the test stack in `scripts/perf/` (stand-in file store with
production-like delays, synthetic company: 16 jobs, 12 people, 900 day files).
Baseline = `main` @ `2e6998f3` (the revision production was serving on
11 Dec 2026). After = this branch. Five runs per journey; the table gives the
median and, in brackets, the fastest–slowest of the five. Five runs show the
size of a change, not a percentile. **Nothing here is a production
measurement** — production is confirmed only from its own `[perf]` log lines
after release (see "After release").

Postgres-backed reads (on in production behind flags) are not exercised by the
stack, so production's starting point for the hours and job reads may differ
from the baseline column.

### Field, phone on site (4× CPU slowdown, 150 ms, 1.6 Mbps) — usable / settled, ms

| Step | Before | After |
|---|---|---|
| Open the app: Today (cold) | 2720 (2374–2774) / 2720 | 1606 (1522–1642) / 2491 |
| Tap Jobs | 2726 (2614–2827) / 3119 | 1261 (1051–1444) / 1681 |
| Tap a job | 4629 (4452–4978) / 6744 | 2759 (2420–3009) / 4804 |
| Back to Jobs (visited) | 2651 (2366–2809) / 2651 | 1138 (1086–1291) / 1138 |
| Tap another job | 5124 (4212–5642) / 6794 | 2846 (2407–3102) / 4733 |
| Tap Hours | 1452 (1191–1610) / 1452 | 1444 (1140–1651) / 1444 |
| Submit today's hours: tap → button reacts / "saved" shown | 46 / 4856 | 50 / 3361 |
| Return to Today (visited) | 2654 (2240–3100) / 2654 | 1689 (1535–1736) / 1689 |
| Refresh Hours | 1486 (1295–1582) / 1709 | 1391 (1283–1500) / 1634 |

### Office, desktop (40 ms, 10 Mbps) — usable / settled, ms

| Step | Before | After |
|---|---|---|
| Sign-in landing: Command Centre (cold) | 5434 (4947–5872) / 8495 | 3131 (3036–3533) / 5241 |
| Go to Jobs | 3570 (3397–4135) / 3648 | 1340 (1079–1383) / 1469 |
| Open a job | 5140 (4801–5836) / 6216 | 2220 (1961–2580) / 3692 |
| Back to Jobs (visited) | 3915 (3653–4068) / 3951 | 1396 (1349–1622) / 1492 |
| Open another job | 5328 (5266–6447) / 6799 | 2521 (1913–2815) / 3746 |
| Open weekly approvals | 3454 (3322–3879) / 3515 | 1513 (1365–1625) / 1546 |
| Browser Back to the job | 27 / 3464 | 19 / 3271 |
| Return to Command Centre (visited) | 3924 (3849–4524) / 3924 | 3352 (2830–3748) / 3449 |
| Refresh weekly approvals | 3551 (2733–3775) / 6174 | 1391 (1144–1475) / 3663 |

### Office on a phone (same phone profile) — usable / settled, ms

| Step | Before | After |
|---|---|---|
| Sign-in landing: Command Centre (cold) | 5790 (5260–5940) / 8777 | 3279 (3020–3858) / 5820 |
| Go to Jobs | 3830 (3645–4028) / 4116 | 1417 (1207–1512) / 1693 |
| Open a job | 5945 (5310–6353) / 6353 | 2122 (1968–2566) / 3656 |
| Back to Jobs (visited) | 3811 (3412–4111) / 3815 | 1559 (1290–1598) / 1664 |
| Open another job | 5936 (4843–6126) / 6552 | 2452 (2094–2727) / 3793 |
| Open weekly approvals | 3903 (3284–4121) / 7007 | 1472 (1353–1599) / 2612 |
| Browser Back to the job | 6291 (4889–6889) / 6557 | 2348 (1805–2677) / 2703 |
| Return to Command Centre (visited) | 4227 (4186–4438) / 4401 | 1511 (1383–1563) / 1681 |
| Refresh weekly approvals | 3382 (3187–3892) / 6325 | 3247 (3072–3645) / 5733 |

### Server time per page, and what the store was asked for

Five loads 6 s apart (so some fall inside the 15 s reuse window and some do
not — the bracket shows both ends). Store calls are per load: listings / downloads.

| Page | Before, ms | Before, calls | After, ms | After, calls |
|---|---|---|---|---|
| Field Today | 2478 (2071–2652) | 3 / 10 | 1367 (1309–1465) | 3 / 10 |
| Field Jobs | 2732 (2273–2800) | 17 / 34 | 1427 (939–1428) | 1 / 33 |
| Field job | 2547 (2402–4887) | 4 / 7 | 1305 (1105–3029) | 2 / 6 |
| Field Hours | 1350 (1261–1541) | 2 / 68 | 1360 (1184–1521) | 2 / 68 |
| Command Centre | 4035 (3837–4384) | 53 / 1066 | 2727 (1375–3886) | 4 / 85 |
| Office Jobs | 3839 (3387–4008) | 50 / 84 | 1462 (1312–1547) | 1 / 133 |
| Office job | 4976 (4844–5718) | 5 / 910 | 2285 (234–2683) | 1 / 10 |
| Weekly approvals | 3128 (2979–3725) | 3 / 46 | 1477 (1191–3644) | 2 / 5 |
| Approvals queue | 2528 (2490–3214) | 1 / 902 | 135 (87–2501) | 0 / 1 |
| Hours · today | 3545 (3372–3826) | 4 / 999 | 3204 (1983–3878) | 4 / 59 |
| People | 1401 (1227–1460) | 2 / 4 | 1173 (1128–1363) | 2 / 4 |

First load on a freshly started server (nothing kept yet), one measurement
each: Command Centre 6.1 s before, 5.5 s after.

### Against the targets

| Target | Result |
|---|---|
| Store downloads per office view ≤ 60 | Met on the job page, approvals, weekly (1–10). Command Centre 85, Jobs 133 (job stats files — small, parallel, no listings). |
| Field: tap a job ≤ 2.5 / 3.5 s | **Missed**: 2.8 / 4.8 s (from 4.6 / 6.7 s). What is left is one store listing plus the page download on a slow connection. |
| Field: submit hours → saved ≤ 3.5 s | Met: 3.4 s (from 4.9 s). |
| Office job page ≤ 2.5 s after a pause | Met: 2.3 s server, 2.2 s usable. |
| Office Jobs list ≤ 0.8 s server | **Missed**: 1.5 s. One listing (~1.1 s) remains: the check that keeps a newly created job from going missing. Kept on purpose. |
| Command Centre ≤ 1.8 s after a pause | **Missed**: 2.7 s median server (1.4 s inside the window). Still lists hours and leave. |
| Weekly approvals ≤ 2.0 s after a pause | Met at the median (1.5 s); 3.6 s on the load that has to list afresh. |

Not improved: field Hours (already one wave), Hours · today after a pause
(four listings remain: hours, leave ×2, users), People.

### What changed, by cause

1. **Hours files were listed and all downloaded again by every reader** (P1,
   P2). One shared reader: a day file is downloaded again only when its listing
   entry changes and only kept when its content proves it is that version;
   readers on one page share a listing; a screen may reuse a listing for 15 s,
   never one from before the viewer's own save. Downloads per office view fell
   from ~900–1066 to 1–133; at most 64 run at once.
2. **A slow "is it really missing?" lookup per optional file** (P3). Job stats,
   field job stats and job contacts take "not found" from the file's own
   address. Listings per view: 50–53 → 1–4 (office), 17 → 1 (field Jobs).
3. **Pages calling their own server over the network** (P4): the field job
   screen, field Jobs, approvals queue and Hours · today now run those handlers
   in-process.
4. **Reads waiting in single file** (P5 and two found while measuring): office
   job page flags; the field job screen's reads now start beside its header
   read; Today's held-gear read starts beside its first wave.
5. **Saving hours waited for two audit notes** (P6): now written after the
   answer where the platform can hold the function open, awaited otherwise.
6. **Field taps fetched the destination twice** (P9): the offline copy is
   fetched four seconds later.

### Checked by hand and by script (test stack, synthetic data)

`scripts/perf/functional.js`, 28 of 28 passing on the final build:
- A worker's save answers only after the day file is in the store; the worker
  reads it back at once; both audit rows are present within a second of the
  answer.
- The office (another browser) saw the new day on the approvals page 9 s after
  the save — inside the 15 s window. With the window at 30 s it took 25 s,
  which is why it was halved.
- The office approves; the approver's next page (carrying the just-saved
  marker) no longer lists the day; the stored day is approved; the worker sees
  it approved.
- With every cache warm: a field worker gets 403 on the approver queue and is
  redirected away from office pages; a signed-out request gets 401 / the
  sign-in page; another account reads only its own days; a leading hand gets
  the scoped queue (48 entries against the office's 70).
- On a slow connection (400 kbps, 400 ms): a save that fails on the network
  shows "Nothing was saved", writes nothing, and never shows "saved"; trying
  again saves once. Browser Back and refresh show the saved day.

Unit tests: 6,996 passing (27 new for the shared reader, the marker and the
after-response helper). Typecheck, lint, the repo guard scripts and
`next build` pass.

Not exercised: payroll batch creation, Xero mappings and Xero draft export
(their reads were not changed — they use the verified payroll read, which does
not go through the shared reader; their existing tests pass), real devices,
Postgres-backed reads.

### Regressions found and fixed along the way

- The first download cap (24 at once) made the first load on a fresh server
  slower than before; raised to 64.
- A fallback path in the after-response helper could run its task twice;
  fixed and covered by a test.
- The 30 s reuse window delayed a worker's new day on the office's screen by
  up to 25 s; halved to 15 s.

### Trade-offs that remain

- On another person's screen, a new or changed day can appear up to 15 s later
  than before (on a server instance that listed within the last 15 s). The
  person who saved or approved is not affected. Anything a write, an export or
  a notification is decided on still lists afresh.
- A first-ever ITP / RFI / plan / contact on a job may take a few seconds
  longer to show in a count.
- Whether audit rows really run after the answer in production depends on the
  platform publishing its request context to these functions. If it does not,
  saves behave exactly as before (rows awaited) and the save-time gain does
  not appear.

### After release

Compare production's own log lines for a week before and after:
`[perf] blob list users/` count per hour, `in-process … ms` for
`time-entries`, `job-hours`, `jobs`, the count of "derived host unreachable"
and "too many open files" errors, and function duration for
`/api/time-entries` POST. No migration, no flag, no data change: rollback is
reverting the PR.
