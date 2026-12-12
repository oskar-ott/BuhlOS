'use strict';

// Complete walk of the per-user time-entry blobs
// (users/<uid>/time-entries/<date>.json) — the read every per-job labour figure
// recomputes from, since there is no per-job hours index (#134).
//
// Every hours walk in api/ used `list({ prefix: 'users/', limit: 5000 })` and
// never followed the cursor — a silent cap (#935): past 5000 blobs under
// users/ (≈ 90 weeks of a 10-worker crew plus audit files) entries would simply
// vanish from per-job labour, the approver queue and the daily digest, with
// no error. This helper pages with `cursor` until `hasMore` is false, so the
// walk is complete regardless of store size.
//
// Audit blobs (users/<uid>/time-entries-audit/…) are excluded — they are the
// hours-audit journal, not entries.
//
// ── One shared reader (2026-12, docs/performance/load-time-plan-2026-12.md) ──
// Production, 11 Dec 2026: every office view listed users/ (~2 s) and then
// downloaded all 868 day files (0.7–2.9 s), once per reader — five readers on
// the Today screen — all started at once, which is where the week's 374
// "fetch failed" fallbacks and "too many open files" errors came from. Three
// rules now live here, and every cross-worker reader goes through them:
//
//   1. Content is kept per file, against the listing's upload time and size,
//      and ONLY when the content proves it is that version (contentVerdict —
//      the stamp-and-size test the payroll read uses). A file whose listing
//      entry has not changed is not downloaded again. Unproven content (a CDN
//      copy that may still be the previous version) is served as it always
//      was, and never kept.
//   2. Downloads run at most FETCH_CONCURRENCY at a time and a file being
//      downloaded is shared between the readers that want it.
//   3. A display reader may reuse a listing made in the last few seconds
//      (`maxAgeMs`), never one older than the caller's own last hours write
//      (`notBefore`, from the marker cookie — hoursReadOptions). Default is
//      what it always was: list afresh.
//
// Decision reads (approve / reject / edit / export / payroll — readEntryVerified
// and payroll-inputs) do not come through here at all.

const { contentVerdict, PUT_SKEW_MS, STALE_SUSPECT_WINDOW_MS } = require('./source-freshness');

// Resolved per call, not at module load: the handler test suites inject a
// per-test `@vercel/blob` fake through the require cache, and a binding
// captured here at first load would keep pointing at the first suite's fake.
function sdk() {
  return require('@vercel/blob');
}

function isTimeEntryBlob(b) {
  if (!b || typeof b.pathname !== 'string') return false;
  return (
    b.pathname.includes('/time-entries/') &&
    !b.pathname.includes('/time-entries-audit/') &&
    b.pathname.endsWith('.json')
  );
}

// ── Listing ──────────────────────────────────────────────────────────────────

// How long a display reader may reuse a listing. Well inside the CDN's own lag
// on an overwritten file (~60 s), so it adds no new class of staleness for
// edits; a brand-new day can appear up to this much later on ANOTHER person's
// screen (measured on the test stack at 30 s: the office saw a worker's new
// day 25 s after the save — halved for that reason). The writer's own screens
// are exempt (notBefore).
const DISPLAY_LISTING_MAX_AGE_MS = 15_000;
// Clock slack between the instance that stamped a write marker and the one
// reading it (the marker travels through the browser, so a real read never
// arrives inside it).
const WRITE_MARKER_SLACK_MS = 250;

let inflightListing = null; // { startedAt, promise }
let lastListing = null; // { startedAt, blobs }
// No listing that STARTED before this instance's last hours write is reused.
let localWriteAt = 0;

async function listAllTimeEntryBlobs() {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  const out = [];
  let cursor;
  let pages = 0;
  const started = Date.now();
  const { list } = sdk();
  do {
    const r = await list({ prefix: 'users/', token, limit: 1000, cursor });
    pages += 1;
    for (const b of (r && r.blobs) || []) if (isTimeEntryBlob(b)) out.push(b);
    cursor = r && r.hasMore ? r.cursor : undefined;
  } while (cursor);
  console.log(`[perf] blob list users/ ${Date.now() - started}ms ${out.length} entries ${pages}p`);
  return out;
}

function usable(listing, opts) {
  if (!listing) return false;
  const maxAgeMs = Number(opts && opts.maxAgeMs) || 0;
  const notBefore = Number(opts && opts.notBefore) || 0;
  if (maxAgeMs <= 0) return false;
  if (Date.now() - listing.startedAt > maxAgeMs) return false;
  // Must have STARTED after the last write this instance or this caller knows of.
  return listing.startedAt >= notBefore && listing.startedAt >= localWriteAt;
}

/**
 * Every time-entry blob ({ pathname, url, size, uploadedAt, … }) under users/,
 * fully paginated. With no options this lists afresh (callers that arrive
 * while a listing is in flight share it, as before). `opts.maxAgeMs` lets a
 * display reader reuse a recent listing; `opts.notBefore` (ms) refuses one
 * that started before that moment. Each caller gets its own array.
 */
async function listTimeEntryBlobs(opts) {
  if (usable(lastListing, opts)) return lastListing.blobs.slice();
  const notBefore = Number(opts && opts.notBefore) || 0;
  // Share an in-flight listing unless the caller needs one that started later.
  if (!inflightListing || inflightListing.startedAt < notBefore || inflightListing.startedAt < localWriteAt) {
    const startedAt = Date.now();
    const promise = listAllTimeEntryBlobs().then(
      (blobs) => {
        if (startedAt >= localWriteAt && (!lastListing || lastListing.startedAt <= startedAt)) {
          lastListing = { startedAt, blobs };
        }
        return blobs;
      },
    );
    const mine = { startedAt, promise };
    inflightListing = mine;
    const clear = () => { if (inflightListing === mine) inflightListing = null; };
    promise.then(clear, clear);
  }
  return (await inflightListing.promise).slice();
}

/** The day-file blobs for ONE calendar date across every user — the walk the
 *  day-scoped readers (on-site crew, day pulse, daily digest, job glance)
 *  share. Fully paginated like listTimeEntryBlobs. */
async function listTimeEntryBlobsForDate(date, opts) {
  const suffix = `/time-entries/${date}.json`;
  return (await listTimeEntryBlobs(opts)).filter((b) => b.pathname.endsWith(suffix));
}

/** An hours write happened on THIS instance: its next read must list afresh,
 *  and the written file's kept content is dropped. Called by writeEntry /
 *  deleteEntry. (Other instances learn from the marker cookie or the window.) */
function noteHoursWrite(pathname) {
  // +1: a listing that started in the same millisecond as the write finished
  // may predate it.
  localWriteAt = Date.now() + 1;
  lastListing = null;
  if (pathname) contentCache.delete(pathname);
}

// ── Content ──────────────────────────────────────────────────────────────────

const FETCH_CONCURRENCY = 64;
const CONTENT_CACHE_MAX = 20_000; // ~40 worker-years of day files; ~1 kB each

const contentCache = new Map(); // pathname → { uploadedMs, size, text }
const inflightContent = new Map(); // pathname|uploadedMs → Promise<entry|null>

let activeFetches = 0;
const fetchQueue = [];
function acquire() {
  if (activeFetches < FETCH_CONCURRENCY) {
    activeFetches += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => fetchQueue.push(resolve));
}
function release() {
  const next = fetchQueue.shift();
  if (next) next();
  else activeFetches -= 1;
}

function uploadedMsOf(b) {
  const v = b && b.uploadedAt;
  const ms = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v || '');
  return Number.isFinite(ms) ? ms : null;
}

/** Keep only content PROVEN to be the listed version: same byte size, and
 *  either the storage stamp sits within the put's own skew of the upload time,
 *  or the file is older than any CDN copy can be stale. */
function provenCurrent(meta, doc, bytes, nowMs) {
  const v = contentVerdict(meta, { doc, bytes }, nowMs);
  if (!v.current || v.sizeMismatch) return false;
  if (!Number.isFinite(meta.size) || meta.uploadedMs == null) return false;
  if (nowMs - meta.uploadedMs > STALE_SUSPECT_WINDOW_MS) return true;
  return v.gapMs != null && v.gapMs <= PUT_SKEW_MS && v.gapMs >= -PUT_SKEW_MS;
}

async function downloadEntry(b, uploadedMs) {
  await acquire();
  try {
    const r = await fetch(b.url + '?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return null;
    const text = await r.text();
    const doc = JSON.parse(text);
    if (uploadedMs != null && Number.isFinite(b.size)) {
      const bytes = Buffer.byteLength(text, 'utf8');
      if (provenCurrent({ uploadedAt: uploadedMs, uploadedMs, size: b.size }, doc, bytes, Date.now())) {
        if (contentCache.size >= CONTENT_CACHE_MAX) contentCache.delete(contentCache.keys().next().value);
        contentCache.set(b.pathname, { uploadedMs, size: b.size, text });
      }
    }
    return doc;
  } catch {
    return null;
  } finally {
    release();
  }
}

/**
 * One listed time-entry blob → its parsed entry, or null when it could not be
 * read (callers that must COUNT unreadable files count the nulls). Every call
 * returns its own object, so a reader may mutate what it gets.
 */
async function readTimeEntryBlob(b) {
  if (!b || typeof b.pathname !== 'string' || !b.url) return null;
  const uploadedMs = uploadedMsOf(b);
  const kept = contentCache.get(b.pathname);
  if (kept && uploadedMs != null && kept.uploadedMs === uploadedMs && kept.size === b.size) {
    try {
      return JSON.parse(kept.text);
    } catch {
      contentCache.delete(b.pathname);
    }
  }
  const flightKey = `${b.pathname}|${uploadedMs}`;
  let flight = inflightContent.get(flightKey);
  if (!flight) {
    flight = downloadEntry(b, uploadedMs).finally(() => inflightContent.delete(flightKey));
    inflightContent.set(flightKey, flight);
    return flight; // the downloader gets the parsed document itself
  }
  const shared = await flight;
  return shared == null ? null : JSON.parse(JSON.stringify(shared));
}

/** Aligned with `blobs`: one entry or null (unreadable) per blob. */
async function readTimeEntryBlobs(blobs) {
  return Promise.all((blobs || []).map(readTimeEntryBlob));
}

/** Fetch + parse each blob; unreadable ones are dropped (callers that must
 *  COUNT unreadable blobs use readTimeEntryBlobs and count the nulls). */
async function fetchTimeEntries(blobs) {
  return (await readTimeEntryBlobs(blobs)).filter(Boolean);
}

// ── "I just saved — show me" marker ──────────────────────────────────────────
// The write and the next page render usually run on different instances (an
// api/*.js function and the page function), so the writer tells the browser
// when it wrote, and the browser's next reads carry that back. Not a secret
// and not trusted for anything but "list afresh": a forged or missing value
// can only make a read do MORE work, or fall back to the ordinary window.

const WRITE_MARKER_COOKIE = 'buhl_hw';
const WRITE_MARKER_MAX_AGE_S = 120;

/** Stamp the response of a successful hours write. Appends to any Set-Cookie
 *  the handler already set. Never throws. */
function markHoursWrite(res) {
  try {
    if (!res || typeof res.setHeader !== 'function') return;
    const cookie = `${WRITE_MARKER_COOKIE}=${Date.now()}; Path=/; Max-Age=${WRITE_MARKER_MAX_AGE_S}; SameSite=Lax; Secure; HttpOnly`;
    const prev = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
    const all = prev == null ? [] : Array.isArray(prev) ? prev.slice() : [String(prev)];
    all.push(cookie);
    res.setHeader('Set-Cookie', all.length === 1 ? all[0] : all);
  } catch {
    /* the marker is an optimisation of freshness, never a reason to fail a write */
  }
}

/** Call at the top of an hours WRITE handler: whatever the handler answers to
 *  a non-GET request is stamped at the moment it answers (so the marker is
 *  never older than the write it stands for). GET / OPTIONS are untouched. */
function markHoursWriteOnResponse(req, res) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method === 'GET' || method === 'OPTIONS' || method === 'HEAD' || !res) return;
  let done = false;
  for (const fn of ['json', 'send', 'end']) {
    const orig = res[fn];
    if (typeof orig !== 'function') continue;
    res[fn] = function stamped(...args) {
      if (!done) {
        done = true;
        if (!res.headersSent) markHoursWrite(res);
      }
      return orig.apply(this, args);
    };
  }
}

function writeMarkerMs(req) {
  const header = (req && req.headers && req.headers.cookie) || '';
  const m = new RegExp(`(?:^|;\\s*)${WRITE_MARKER_COOKIE}=(\\d{10,16})`).exec(header);
  if (!m) return 0;
  const ms = Number(m[1]);
  return Number.isFinite(ms) ? ms : 0;
}

/** Listing options for a DISPLAY read made on behalf of `req`: reuse a recent
 *  listing, but never one from before this browser's last hours write. */
function hoursReadOptions(req) {
  const marker = writeMarkerMs(req);
  return {
    maxAgeMs: DISPLAY_LISTING_MAX_AGE_MS,
    // Capped at now: a marker from the future (clock skew), or a read inside
    // the slack, must not make every reader on a page start its own listing.
    notBefore: marker ? Math.min(marker + WRITE_MARKER_SLACK_MS, Date.now()) : 0,
  };
}

function __resetForTests() {
  inflightListing = null;
  lastListing = null;
  localWriteAt = 0;
  contentCache.clear();
  inflightContent.clear();
  activeFetches = 0;
  fetchQueue.length = 0;
}

module.exports = {
  listTimeEntryBlobs,
  listTimeEntryBlobsForDate,
  fetchTimeEntries,
  readTimeEntryBlob,
  readTimeEntryBlobs,
  isTimeEntryBlob,
  noteHoursWrite,
  markHoursWrite,
  markHoursWriteOnResponse,
  hoursReadOptions,
  DISPLAY_LISTING_MAX_AGE_MS,
  WRITE_MARKER_COOKIE,
  __resetForTests,
  __contentCacheSize: () => contentCache.size,
};
