const { readBlob, readBlobIfPresent, writeBlob, deleteBlob, setNoCache } = require('./_lib/blob');
const { tagsFromBlob } = require('./_lib/tags-store');
const { requireAuth, getCurrentUser, canManageJob, isLeadingHandRole, canViewDraftJobs, canViewArchivedJobs, isFieldRole, isClientRole, isAdminRole, isOwnerRole } = require('./_lib/auth');
const { redactJobForViewer } = require('./_lib/job-redaction');
const { readAdminJobsWithPgOverlay, readPhilJobsWithPgOverlay } = require('./_lib/job-read-projection');
const { recordJobsRead } = require('./_lib/job-read-diagnostics');
const { mirrorJobToPg } = require('./_lib/jobs-mirror');
const { isFlagOnSync, isFlagEnabled } = require('./_lib/feature-flags');
const { readJobsSummary, readFieldJobStats, countActiveSnagsV2, countActiveItps } = require('./_lib/jobs-summary');
// One lifecycle vocabulary for every gate below (docs/job-lifecycle.md): a
// finished job stays in the crew's lists for GRACE_DAYS ("finishing"), then
// leaves the default lists but stays openable + searchable ("closed").
const {
  jobPhase, isFieldListedByDefault, isFieldOpenable, lifecycleStamps, jobMatchesQuery,
} = require('./_lib/job-lifecycle');
const { readJobDetailProjection } = require('./_lib/job-detail-projection');
const { readAdminJobDetailFromPg, persistAdminExtras } = require('./_lib/job-detail-pg');
const { recordAdminJobDetailRead } = require('./_lib/admin-job-detail-read-diagnostics');

/** Cap on ?scope=history results — a phone search, not a ledger export. */
const HISTORY_SEARCH_LIMIT = 25;
// Canonical job statuses — keep in sync with src/domains/jobs/schema.ts JOB_STATUSES.
const VALID_JOB_STATUS = new Set(['active', 'complete', 'archived', 'on_hold', 'draft']);
const { validateAreaGroups, findDuplicateLiveAreaId, validateTasks, validateCustomFields, visibleStructural } = require('./_lib/validation');

// #200: scope-of-work items — { id, title, detail, order }. ≤50 items,
// title required ≤200, detail ≤2000 (a pasted 10-page PDF is a hard 400,
// never silent truncation). Server ids; order rewritten 0..n-1.
function validateScopeOfWork(raw) {
  if (!Array.isArray(raw)) return { ok: false, error: 'scopeOfWork must be an array' };
  if (raw.length > 50) return { ok: false, error: 'scopeOfWork: 50 items max' };
  const items = [];
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i];
    if (!it || typeof it !== 'object') return { ok: false, error: `scopeOfWork[${i}] must be an object` };
    const title = String(it.title || '').trim();
    if (!title) return { ok: false, error: `scopeOfWork[${i}].title required` };
    if (title.length > 200) return { ok: false, error: `scopeOfWork[${i}].title too long (200 max)` };
    const detail = it.detail === undefined || it.detail === null ? '' : String(it.detail);
    if (detail.length > 2000) {
      return { ok: false, error: `scopeOfWork[${i}].detail too long (2000 characters max — split it into items)` };
    }
    items.push({
      id: it.id && String(it.id).startsWith('sw_') ? String(it.id) : 'sw_' + Date.now().toString(36) + i + Math.random().toString(36).slice(2, 5),
      title,
      detail,
      order: i,
    });
  }
  return { ok: true, items };
}
const { areaProgressPct, jobTaskCounts } = require('./_lib/job-tasks');
const { createJob } = require('./_lib/job-create');
const { append: appendAuditLog } = require('./_lib/audit-log');
const { buildJobCreatedEntry } = require('./_lib/job-create-audit');
const { appendAudit } = require('./_lib/job-audit');
const jobCodes = require('./_lib/job-codes');
const { testJobDeleteEligibility } = require('./_lib/test-data');
const { buildDuplicatePayload, copyName } = require('./_lib/job-duplicate');

// slugify / module-flag helpers / Job Basics validator are the canonical
// copies in api/_lib/job-fields.js so the shared job creator (#244) and this
// handler share ONE definition. Re-exposed under the same local names here so
// the rest of this file (POST / PUT / duplicate / GET) is unchanged.
const {
  slugify,
  sanitizeModules,
  effectiveModules,
  validateJobBasics,
} = require('./_lib/job-fields');

// Project a job for response — filter archived areaGroups/areas/tasks
// (R2) and apply explicit `order` (R4). Returns a copy; never mutates.
// Pass { includeArchived: true } on admin editor reads.
function projectJobStructure(job, { includeArchived = false } = {}) {
  if (!job) return job;
  const out = { ...job };
  if (Array.isArray(job.areaGroups)) {
    out.areaGroups = visibleStructural(job.areaGroups, { includeArchived }).map(g => ({
      ...g,
      areas: visibleStructural(g.areas || [], { includeArchived }),
    }));
  }
  if (Array.isArray(job.roughInTasks)) {
    out.roughInTasks = visibleStructural(job.roughInTasks, { includeArchived });
  }
  if (Array.isArray(job.fitOffTasks)) {
    out.fitOffTasks = visibleStructural(job.fitOffTasks, { includeArchived });
  }
  return out;
}

// Aggregate job-level stats. #198: pct is now THE canonical pooled
// task-count progress (jobTaskCounts — archived excluded, % only where a
// total exists), replacing the old average-of-area-percentages. Counts ride
// alongside so surfaces can stay counts-first.
//
// Snags counted as those with status === 'Open'.
function computeJobStats(job, data) {
  const dwellings = (data && data.dwellings) || {};
  const snags     = (data && data.snags)     || [];
  const groups    = (job && job.areaGroups)  || [];
  const areas = groups.flatMap(g => (g.areas || []));
  const areaCount = areas.length;
  const counts = jobTaskCounts(job, dwellings);
  const pct = counts.total ? Math.round((counts.complete / counts.total) * 100) : null;
  const openSnags = snags.filter(s => s && s.status === 'Open').length;
  return { pct, openSnags, areaCount, tasksTotal: counts.total, tasksComplete: counts.complete };
}

// Crew tally for the stats* fields — counts field + leading-hand users assigned
// to each job. One users.json read; shared by the list and single-job GETs so
// they can never disagree.
async function loadCrewCountByJob() {
  const crewCountByJob = {};
  try {
    const usersBlob = await readBlob('users.json', { users: [] });
    (usersBlob.users || []).forEach(u => {
      if (isFieldRole(u.role) || isLeadingHandRole(u.role)) {
        (u.assignedJobIds || []).forEach(jid => {
          crewCountByJob[jid] = (crewCountByJob[jid] || 0) + 1;
        });
      }
    });
  } catch (e) { /* tolerate missing */ }
  return crewCountByJob;
}

// Per-job stats enrichment used by BOTH the /jobs list (?withStats=1) and the
// single-job hub GET (?id=…&withStats=1) — extracted so the two surfaces can't
// drift (a single-job request used to skip this and read every stats* field as
// undefined, which collapsed the hub's Status/attention card, section count
// chips and Test&tag card into a fabricated "all clear"). One blob read per
// job; fine at both the list and single-job scale. Fails soft per job — the
// caller still gets the core job with stats absent rather than a 500.
// The stats cards read five files that most jobs never have (tags, ITPs, the
// plans index, RFIs, and the one global material-requests list). readBlob
// confirms each absence with a list() round trip — about a second each, and
// the office jobs list paid it for every job on every load (measured on the
// production-shaped stack: 49 list calls for 16 jobs). A 404 on the file's own
// address is the same answer for a count on a card, without the list. Display
// only: nothing here decides a write.
async function readOptional(key, fallback) {
  const v = await readBlobIfPresent(key);
  return v == null ? fallback : v;
}

async function enrichJobsWithStats(jobs, crewCountByJob) {
  // Deliver-card counts (Job Builder redesign follow-up): material requests
  // live in ONE global blob, so read it once per enrichment — not per job —
  // and count the still-in-motion requests (requested/approved/ordered;
  // delivered + cancelled are done) per job. Fail-soft to an empty map.
  const openMaterialsByJob = {};
  try {
    const mr = await readOptional('material-requests.json', { requests: [] });
    for (const r of (mr && Array.isArray(mr.requests) ? mr.requests : [])) {
      if (!r || !r.jobId) continue;
      if (r.status === 'requested' || r.status === 'approved' || r.status === 'ordered') {
        openMaterialsByJob[r.jobId] = (openMaterialsByJob[r.jobId] || 0) + 1;
      }
    }
  } catch { /* stats absent beats a 500 — the cards just show no number */ }
  // Tag-expiry totals come from per-job tags.json. Parse dd/mm/yyyy and
  // count expired (already past) + soon (≤14 days).
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const todayMs = today.getTime();
  const cutoffMs = todayMs + 14 * 24 * 60 * 60 * 1000;
  const parseDDMM = s => {
    if (!s) return NaN;
    const m = String(s).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) return new Date(+m[3], +m[2] - 1, +m[1]).getTime();
    const m2 = String(s).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m2) return new Date(+m2[1], +m2[2] - 1, +m2[3]).getTime();
    return NaN;
  };

  return Promise.all(jobs.map(async j => {
    try {
      const [d, tagsBlob, itpsBlob, plansBlob, rfisBlob] = await Promise.all([
        readBlob(`jobs/${j.id}/data.json`, { dwellings: {}, snags: [] }),
        readOptional(`jobs/${j.id}/tags.json`, { tags: [] }).catch(() => ({ tags: [] })),
        // E1a: per-job ITP instances live on a separate blob, not on
        // data.json — see api/job-itps.js. Missing blob (no ITPs ever
        // attached) falls back to { instances: [] }.
        readOptional(`jobs/${j.id}/itps.json`, { instances: [] }).catch(() => ({ instances: [] })),
        // E2: per-job plan/spec index lives on its own blob — see
        // api/plans.js. Missing blob (no plans uploaded yet) falls back to
        // { plans: [] } so statsDocumentsCurrent reads as 0 not a reject.
        readOptional(`jobs/${j.id}/plans-index.json`, { plans: [] }).catch(() => ({ plans: [] })),
        // Deliver-card RFI count: per-job register (api/rfis.js). Rides the
        // same parallel fan-out, so wall-clock cost ≈ unchanged. Missing blob
        // (no RFIs raised) falls back to { rfis: [] }.
        readOptional(`jobs/${j.id}/rfis.json`, { rfis: [] }).catch(() => ({ rfis: [] })),
      ]);
      const stats = computeJobStats(j, d);
      let expiredTags = 0, expiringTags = 0;
      for (const t of tagsFromBlob(tagsBlob)) {
        const ms = parseDDMM(t.expiryDate);
        if (!Number.isFinite(ms)) continue;
        if (ms < todayMs) expiredTags++;
        else if (ms <= cutoffMs) expiringTags++;
      }
      // V2 namespace counts for the rebuild admin jobs index. computeJobStats
      // counts the legacy snags[] array; the rebuild surfaces consume the
      // parallel evidence[] + snagsV2[] arrays on the same data.json. Both
      // reads share the single data.json fetch above — zero extra blob hits.
      const evidenceArr = Array.isArray(d.evidence) ? d.evidence : [];
      let evidencePendingV2 = 0;
      for (const e of evidenceArr) {
        const s = e && e.status;
        if (s === 'submitted' || s === 'pending_upload') evidencePendingV2++;
      }
      // statsSnagsV2Active / statsItpsActive via the SHARED counters (single
      // source of truth with the summary withStats path — api/_lib/jobs-summary.js
      // countActiveSnagsV2 / countActiveItps) so the two read paths can't diverge.
      const snagsActiveV2 = countActiveSnagsV2(d);
      const itpsActive = countActiveItps(itpsBlob);
      // statsItpsNeedsReview = the witnessed subset (Command Centre "ITPs needing
      // sign-off" queue) — admin-only, not a field stat, so it stays here.
      const itpsArr = Array.isArray(itpsBlob && itpsBlob.instances) ? itpsBlob.instances : [];
      let itpsNeedsReview = 0;
      for (const inst of itpsArr) {
        if (inst && !inst.archived && inst.status === 'witnessed') itpsNeedsReview++;
      }
      // E2: current (non-superseded, non-archived) plan/spec rows. Legacy rows
      // without a `status` default to 'current' (matches api/plans.js).
      const plansArr = Array.isArray(plansBlob && plansBlob.plans) ? plansBlob.plans : [];
      let documentsCurrent = 0;
      for (const p of plansArr) {
        if (!p) continue;
        const st = p.status;
        if (!st || st === 'current') documentsCurrent++;
      }
      // Deliver-card RFI count: awaiting an answer = open | sent (answered
      // and closed are resolved; api/rfis.js owns the lifecycle).
      const rfisArr = Array.isArray(rfisBlob && rfisBlob.rfis) ? rfisBlob.rfis : [];
      let rfisOpen = 0;
      for (const r of rfisArr) {
        if (r && (r.status === 'open' || r.status === 'sent')) rfisOpen++;
      }
      return Object.assign({}, j, {
        statsPct:               stats.pct,
        statsTasksTotal:        stats.tasksTotal,
        statsTasksComplete:     stats.tasksComplete,
        statsOpenSnags:         stats.openSnags,
        statsCrewCount:         crewCountByJob[j.id] || 0,
        statsAreaCount:         stats.areaCount,
        statsExpiredTags:       expiredTags,
        statsExpiringTags:      expiringTags,
        statsEvidenceV2Pending: evidencePendingV2,
        statsSnagsV2Active:     snagsActiveV2,
        statsItpsActive:        itpsActive,
        statsItpsNeedsReview:   itpsNeedsReview,
        statsDocumentsCurrent:  documentsCurrent,
        statsMaterialRequestsOpen: openMaterialsByJob[j.id] || 0,
        statsRfisOpen:          rfisOpen,
      });
    } catch (e) {
      // Fail soft — caller still gets the core job, stats just absent.
      return Object.assign({}, j, {
        statsPct: null, statsTasksTotal: 0, statsTasksComplete: 0, statsOpenSnags: 0,
        statsCrewCount: crewCountByJob[j.id] || 0,
        statsAreaCount: 0,
        statsExpiredTags: 0, statsExpiringTags: 0,
        statsEvidenceV2Pending: 0, statsSnagsV2Active: 0,
        statsItpsActive: 0,
        statsItpsNeedsReview: 0,
        statsDocumentsCurrent: 0,
        statsMaterialRequestsOpen: 0,
        statsRfisOpen: 0,
      });
    }
  }));
}

// Phil sharpened W2b — the flag-gated FIELD create ("+ New job" on /phil/jobs).
// Reached only for a field/leading-hand caller with `phil_sharpened` enabled
// (the POST gate above this in the handler). Accepts a RESTRICTED body —
// { name (required), code (required, IV####), siteAddress?, clientName? } and
// NOTHING else: structure / money / modules / clientUserId (portal login) in the
// body are ignored, so a
// field phone can never smuggle a full admin create through this branch.
// Routes through createJob (THE one sanctioned jobs.json job writer — one
// jobs.json write) with safe defaults: status 'active', empty structure.
// After the create, the CREATOR is auto-assigned (one users.json write) —
// field job visibility is users.json assignedJobIds, so without this the
// worker could never see the job they just made.
// Auto-assign the creator — ONE users.json write, mutating only the
// creator's assignedJobIds (same read-modify-write shape as api/crew.js).
// Idempotent: already-assigned means no write at all, so the retry path
// re-runs it safely. If it fails the job exists but is invisible to the
// worker, so we say exactly that (P7 — honest failure) rather than
// pretending success. Returns the error response when it failed, null on ok.
async function assignJobToCreator(me, jobId, code, res) {
  try {
    const usersData = await readBlob('users.json', { users: [] });
    const creator = (usersData.users || []).find(u => u && u.id === me.id);
    if (!creator) throw new Error('creator not found in users.json');
    if (!(creator.assignedJobIds || []).includes(jobId)) {
      creator.assignedJobIds = [...(creator.assignedJobIds || []), jobId];
      await writeBlob('users.json', usersData);
    }
    return null;
  } catch (e) {
    console.error('phil field create: auto-assign failed', e && e.message);
    return res.status(500).json({
      error: `The job was created as ${code} but couldn't be put on your list — ask the office to assign you to it. Don't create it again.`,
    });
  }
}

async function handlePhilFieldCreate(req, res, me, data) {
  const body = req.body || {};

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'name required' });

  // Code is REQUIRED on the field path (it's the whole point of the form —
  // hours/invoices line up under the one ref). ServiceMate-range and
  // 7000-series custom refs are both just IV#### codes server-side; format +
  // uniqueness are enforced in createJob (400 bad format / 409 duplicate).
  //
  // With job_code_auto on (#1152) the worker may send NO code: BuhlOS issues
  // the next number in createJob. A code that IS sent is held to the same
  // format as before.
  const autoCode = await isFlagEnabled('job_code_auto', me);
  const noCode = body.code === undefined || body.code === null || body.code === '';
  const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
  if (!(autoCode && noCode) && !/^IV\d{4}$/.test(code)) {
    return res.status(400).json({ error: 'code must be IV followed by 4 digits (e.g. IV0041)' });
  }

  // Retry idempotency: this create can take longer than the client's write
  // timeout (multi-blob-write path), so a worker may retry a create that
  // ALREADY LANDED. If the clashing code belongs to a job THIS SAME worker
  // created (createdByUserId stamp, phil path only) with the SAME name, that
  // retry is the same intent — return 200 with the existing job instead of
  // 409ing the worker against their own invisible job. Also re-runs the
  // auto-assign, so a first attempt that died between the two writes heals
  // here. Genuine clashes (different user or different name) keep the 409
  // from createJob below, message unchanged.
  //
  // A create with NO code (BuhlOS issues it) has no code to recognise the
  // retry by, so it is recognised by the job itself: the id is made from the
  // name, and a job with that id, that name and THIS worker's creator stamp
  // is their own first attempt. Checked BEFORE a number is issued, so a retry
  // never uses up a second number.
  const clash = code
    ? (data.jobs || []).find(
        j => j && typeof j.code === 'string' && j.code.toUpperCase() === code,
      )
    : (data.jobs || []).find(j => j && j.id === slugify(name));
  if (clash) {
    const sameCreator = clash.createdByUserId === me.id;
    const sameName =
      typeof clash.name === 'string' &&
      clash.name.trim().toLowerCase() === name.toLowerCase();
    if (sameCreator && sameName) {
      const assignErr = await assignJobToCreator(me, clash.id, clash.code || code, res);
      if (assignErr) return assignErr;
      return res.status(200).json({
        job: redactJobForViewer(
          { ...projectJobStructure(clash), modules: effectiveModules(clash) },
          me.role,
        ),
      });
    }
  }

  // Whitelist-only input: exactly these fields reach createJob (the creator
  // stamp is server-set — never from the body).
  const input = { name, status: 'active', createdByUserId: me.id };
  if (code) input.code = code;
  if (typeof body.siteAddress === 'string' && body.siteAddress.trim()) {
    input.siteAddress = body.siteAddress.trim();
  }
  // The builder/client the job is for (owner pull 2026-11-15: "enter the
  // builder/client in the creation form" on mobile). Free-text site language,
  // the same basics field the office form sets — NOT clientUserId (portal
  // login), which stays office-only. Length-capped by validateJobBasics.
  if (typeof body.clientName === 'string' && body.clientName.trim()) {
    input.clientName = body.clientName.trim();
  }

  const result = await createJob(data, input, { autoCode, actor: { id: me.id, name: me.name || me.username } });
  if (!result.ok) {
    // createJob's duplicate-code 409 names the clashing job and its 400
    // id-collision message confirms a name exists — fine for the office,
    // but on this field path either would let any phil_sharpened worker
    // enumerate company job names/codes they can't otherwise see. Return
    // generic text; the field form only needs "taken, pick another".
    if (result.status === 409) {
      return res.status(409).json({ error: `code ${code} is already in use — pick another, or check with the office` });
    }
    if (result.status === 400 && /already exists/i.test(String(result.error || ''))) {
      return res.status(400).json({ error: 'a job with that name already exists — use a different name' });
    }
    return res.status(result.status).json({ error: result.error });
  }
  const job = result.job;

  const assignErr = await assignJobToCreator(me, job.id, job.code || code, res);
  if (assignErr) return assignErr;

  // Canonical audit journal (#581 pattern) — best-effort after the writes,
  // source 'phil' so the office can see it was born in the field.
  await appendAuditLog(
    buildJobCreatedEntry({ actor: me, job, source: 'phil' }),
  ).catch(() => {});

  return res.status(200).json({
    job: redactJobForViewer(
      { ...projectJobStructure(job), modules: effectiveModules(job) },
      me.role,
    ),
  });
}

module.exports = async (req, res) => {
  setNoCache(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  // Perf (Phil mobile LCP): serve the FIELD/leading-hand plain job LIST from the
  // small derived jobs-summary.json instead of reading+parsing the full jobs.json
  // monolith (~3.5s). ENV-gated (isFlagOnSync = no flags.json read) so when DARK
  // this block is a cheap boolean and the #674 path below stays byte-identical.
  // Scope: the field LIST (no ?id; single-job needs full structure → full read).
  // ?withStats=1 is supported via lightweight per-job stat reads (snags + ITPs
  // only — the two chips /phil/jobs renders); task/area stats (which need
  // areaGroups) are NOT served on this path. Admin/client fall through. The
  // summary is freshness-validated and falls back to the full read on ANY miss/error.
  if (
    req.method === 'GET' &&
    !(req.query && req.query.id) &&
    isFlagOnSync('phil_jobs_summary_read')
  ) {
    const me = await getCurrentUser(req);
    if (!me) return res.status(401).json({ error: 'not authenticated' });
    // Field/LH only. This TAKES PRECEDENCE over the J7 supabase_read_phil_jobs PG
    // overlay for the field plain LIST: the overlay rides on top of the full
    // jobs.json read (it does not remove the ~3.5s monolith fetch), so it does
    // not fix LCP; the summary does. Output stays parity-correct because the
    // summary is built from the SAME Blob spine (jobs.json) the overlay falls
    // back to, and jobs.json is kept current by supabase_dual_write_jobs (PG
    // remains the truth for admin reads + dual-write; the field LIST reads the
    // dual-written, drift-alarmed Blob spine via the summary). Clients use a
    // different visibility filter (kept on the full read). Any failure → fall
    // through to the authoritative full read.
    if (isFieldRole(me.role) || isLeadingHandRole(me.role)) {
      try {
        const { records } = await readJobsSummary();
        // ?scope=history&q=<text>: the crew's way BACK to a closed job (a
        // callback weeks later). Every openable job — active, finishing AND
        // closed — matched by name / IV code / street, capped so a company
        // with years of history never ships its whole ledger to a phone.
        // Draft/archived stay office-only. Read-only; nothing is reopened.
        if (req.query && req.query.scope === 'history') {
          const q = String(req.query.q || '').trim();
          if (q.length < 2) return res.status(200).json({ jobs: [] });
          const hits = records
            .filter((j) => isFieldOpenable(j) && jobMatchesQuery(j, q))
            .slice(0, HISTORY_SEARCH_LIMIT)
            .map((j) => Object.assign({}, redactJobForViewer(j, me.role), { phase: jobPhase(j) }));
          return res.status(200).json({ jobs: hits });
        }
        // Default list = what the crew needs TODAY: every active / on-hold /
        // finishing (within the callback window) job. Closed jobs are reached
        // through scope=history above; draft/archived never (office-only).
        // All-jobs access: field/LH see EVERY such job, not just assigned ones.
        let visible = records.filter((j) => isFieldListedByDefault(j));
        // ?withStats=1: attach ONLY the two stats /phil/jobs renders
        // (statsSnagsV2Active, statsItpsActive), computed from the per-job
        // data.json + itps.json (the SAME shared counters the full path uses) —
        // no areaGroups, no monolith. Task/area stats are deliberately omitted
        // (the field list never reads them; see philJobsListSignals).
        if (req.query && req.query.withStats === '1') {
          const statsByJob = await readFieldJobStats(visible.map((j) => j.id));
          visible = visible.map((j) => Object.assign({}, j, statsByJob[j.id] || {
            statsSnagsV2Active: 0,
            statsItpsActive: 0,
          }));
        }
        // Same redaction boundary as the full path (typeName already resolved in
        // the record; money omitted from the record entirely).
        return res.status(200).json({
          jobs: visible.map((j) => Object.assign({}, redactJobForViewer(j, me.role), { phase: jobPhase(j) })),
        });
      } catch (e) {
        console.error('jobs-summary read failed; falling back to full jobs.json', e && e.message);
        // fall through to the full read below
      }
    }
    // Admin opt-in base list from the summary (?summary=1, no ?withStats): serve
    // the small jobs-summary base (id/name/status/ref/site/type + kept non-money
    // fields such as cashWatch) instead of the ~3.5-8s jobs.json monolith — for
    // admin surfaces that need ONLY base fields: the /employees active-jobs picker
    // (id/name/ref) and the /reports cash-watch tile (job.cashWatch). OPT-IN so
    // existing admin plain /api/jobs consumers (no ?summary) keep the full read +
    // money + structure. Admin sees all statuses (parity with the admin plain
    // list); redactJobForViewer is a no-op for admin and the summary already omits
    // money. Any error → full read fallback.
    if (isAdminRole(me.role) && req.query && req.query.summary === '1') {
      try {
        const { records } = await readJobsSummary();
        return res.status(200).json({ jobs: records.map((j) => redactJobForViewer(j, me.role)) });
      } catch (e) {
        console.error('admin summary base read failed; falling back to full jobs.json', e && e.message);
        // fall through to the full read below
      }
    }
    // Not eligible (admin/client) or summary errored → fall through.
    // getCurrentUser below is a cheap cache hit (users.json, 5s TTL).
  }

  // Perf (Phil mobile job-detail LCP): serve the FIELD/leading-hand SINGLE-JOB
  // detail GET (?id=, the read behind /phil/jobs/[jobId]) from the small per-job
  // jobs/<id>/field-detail.json projection instead of reading+parsing the whole
  // jobs.json monolith (~3.5s) to return one job. The structure-bearing sibling of
  // the LIST summary above — same ENV-gate, same freshness/fallback contract, and
  // the SAME precedence over the J7 supabase_read_phil_jobs PG overlay for the
  // field read (the projection rides the dual-written Blob spine jobs.json; PG
  // stays truth for admin reads + dual-write — see the list block above). Scope:
  // field/LH, an ASSIGNED job, and NO ?withStats / ?includeArchived (admin-only
  // knobs → full read). The read path runs the SAME projectJobStructure +
  // effectiveModules + redactJobForViewer pipeline on the small record that the
  // full read runs on the monolith, so the response is byte-identical (modulo
  // money, which field/LH never see). ANY miss / stale / draft / archived / error
  // → fall through to the authoritative full read (the one place that enforces
  // 404/403 + every visibility rule).
  if (
    req.method === 'GET' &&
    req.query &&
    req.query.id &&
    req.query.withStats !== '1' &&
    req.query.includeArchived !== '1' &&
    isFlagOnSync('phil_jobs_summary_read')
  ) {
    const me = await getCurrentUser(req);
    if (!me) return res.status(401).json({ error: 'not authenticated' });
    if (isFieldRole(me.role) || isLeadingHandRole(me.role)) {
      try {
        const { record } = await readJobDetailProjection(req.query.id);
        // Only short-circuit the happy path: the job exists and is live. Draft and
        // archived are office-only (field/LH 404) — defer to the full read so the
        // exact 404/403 semantics live in exactly one place.
        if (record && isFieldOpenable(record)) {
          const cleaned = projectJobStructure(record, { includeArchived: false });
          const projected = { ...cleaned, modules: effectiveModules(record) };
          return res.status(200).json({ job: redactJobForViewer(projected, me.role) });
        }
        // null (not in monolith) / draft / archived → fall through to the full read.
      } catch (e) {
        console.error('job-detail projection read failed; falling back to full jobs.json', e && e.message);
        // fall through to the authoritative full read below
      }
    }
    // Not eligible (admin/client/unassigned) or projection errored → fall through.
  }

  // Perf (admin job-hub LCP, #152): ADMIN single-job PG DIRECT read — the first
  // admin read that skips the jobs.json monolith (~2.5s cold) entirely. The
  // job's migrated structure is reconstructed from the Postgres mirror (scoped
  // to that ONE job) and the Blob-only remainder (money, customFields,
  // scopeOfWork, modules, …) comes from the tiny derived
  // jobs/<id>/admin-extras.json. DOUBLE-gated inside readAdminJobDetailFromPg —
  // extras fresh against jobs.json's blob uploadedAt AND PG hash-identical to
  // the Blob structure stamped at build time — so a write or a lagging
  // dual-write mirror always falls back to the full read below (never stale;
  // output == Blob). The served path runs the SAME projectJobStructure +
  // effectiveModules + withStats enrichment + redactJobForViewer pipeline as
  // the full read. ADMIN TIER ONLY (the extras record carries the commercial
  // fields, exactly like jobs.json itself); field/LH keep the money-stripped
  // field-detail path above and clients always take the full read. ANY miss /
  // stale / drift / gate-denial / error → fall through to the authoritative
  // full read (the one place that owns 404/403 semantics), which then rebuilds
  // the extras best-effort so the NEXT read is fast.
  let adminExtrasRebuild = null; // { uploadedAt } when the fast path asked for a rebuild
  if (
    req.method === 'GET' &&
    req.query &&
    req.query.id &&
    process.env.SUPABASE_DB_URL
  ) {
    const me = await getCurrentUser(req);
    if (!me) return res.status(401).json({ error: 'not authenticated' });
    if (isAdminRole(me.role)) {
      try {
        const { job: pgJob, diag } = await readAdminJobDetailFromPg(req.query.id);
        recordAdminJobDetailRead(diag);
        if (diag.rebuildExtras && diag.uploadedAt) {
          adminExtrasRebuild = { uploadedAt: diag.uploadedAt };
        }
        if (pgJob) {
          // The SAME visibility gates as the full read below, evaluated on the
          // hash-verified merged job (status/clientUserId == Blob). Any denial
          // → fall through so the exact 404/403 semantics live in one place.
          const statusDenied =
            (pgJob.status === 'draft' && !canViewDraftJobs(me.role)) ||
            (pgJob.status === 'archived' && !canViewArchivedJobs(me.role)) ||
            (pgJob.status === 'complete' && !canViewArchivedJobs(me.role));
          const canSee =
            canManageJob(me, req.query.id) ||
            (me.assignedJobIds || []).includes(req.query.id) ||
            (isClientRole(me.role) && pgJob.clientUserId === me.id);
          if (!statusDenied && canSee) {
            const includeArchived =
              req.query.includeArchived === '1' && canViewArchivedJobs(me.role);
            const cleaned = projectJobStructure(pgJob, { includeArchived });
            const projected = { ...cleaned, modules: effectiveModules(pgJob) };
            if (req.query.withStats === '1') {
              const crewCountByJob = await loadCrewCountByJob();
              const [enrichedSingle] = await enrichJobsWithStats([projected], crewCountByJob);
              return res.status(200).json({ job: redactJobForViewer(enrichedSingle, me.role) });
            }
            return res.status(200).json({ job: redactJobForViewer(projected, me.role) });
          }
        }
      } catch (e) {
        console.error('admin job-detail PG read failed; falling back to full jobs.json', e && e.message);
        // fall through to the authoritative full read below
      }
    }
    // Not admin-tier, gates denied, or the PG read missed → fall through.
  }

  // Perf (admin Command Centre LCP): /api/jobs?withStats=1&statsOnly=1 serves the
  // ADMIN jobs list with ONLY the per-job COUNT stats the Command Centre aggregates
  // (crew / evidence-pending / snags-active / ITPs-needs-review) — it never reads
  // the areaGroups-derived task counts (statsTasksTotal/Pct/areaCount). So it builds
  // from the small jobs-summary base + the SAME enrichJobsWithStats per-job reads,
  // SKIPPING the ~8s jobs.json monolith (measured prod: jobs?withStats=1 ~8s vs the
  // other snapshot reads ~3s — the monolith was the sole gate of the landing). The
  // areaGroups-derived stats come out 0/null on summary records (no structure) and
  // are STRIPPED here — omitted, never served as a fabricated task count (P7). Same
  // ENV flag + freshness/fallback contract as the field summary; any error → full
  // read below. Output for the kept count stats is parity-identical (same
  // enrichJobsWithStats, same per-job blobs). Admin tier only (the Command Centre).
  if (
    req.method === 'GET' &&
    !(req.query && req.query.id) &&
    req.query &&
    req.query.statsOnly === '1' &&
    req.query.withStats === '1' &&
    isFlagOnSync('phil_jobs_summary_read')
  ) {
    const me = await getCurrentUser(req);
    if (!me) return res.status(401).json({ error: 'not authenticated' });
    if (isAdminRole(me.role)) {
      try {
        const { records } = await readJobsSummary();
        const crewCountByJob = await loadCrewCountByJob();
        const enriched = await enrichJobsWithStats(records, crewCountByJob);
        // areaGroups-derived stats are meaningless on structure-less summary
        // records — drop them so no consumer reads a fabricated task count.
        const TASK_STATS = ['statsPct', 'statsTasksTotal', 'statsTasksComplete', 'statsAreaCount'];
        const out = enriched.map((j) => {
          const c = Object.assign({}, j);
          for (const k of TASK_STATS) delete c[k];
          return c;
        });
        return res.status(200).json({ jobs: out.map((j) => redactJobForViewer(j, me.role)) });
      } catch (e) {
        console.error('admin statsOnly read failed; falling back to full jobs.json', e && e.message);
        // fall through to the authoritative full read below
      }
    }
    // Not admin or statsOnly errored → fall through to the full read.
  }

  // Perf (Phil mobile LCP): the field/Phil GET path was gated on a chain of
  // INDEPENDENT cold blob reads run serially — users.json (auth, via
  // getCurrentUser), jobs.json (the dominant ~2.5s read), and, on the list GET,
  // job-types.json (the type-name lookup). None depends on another's CONTENT,
  // so firing them together collapses the serial wall-clock (~sum) to ~max(read).
  // The 401 gate still runs BEFORE any data is used; an unauthenticated request
  // just discards the side-effect-free reads (same pattern as #670). job-types is
  // only needed by the list GET, so it is only prefetched there. Output is
  // byte-identical to the serial version (proven by jobs-api parity tests).
  const wantsJobTypes = req.method === 'GET' && !(req.query && req.query.id);
  const [me, data, jobTypesData] = await Promise.all([
    getCurrentUser(req),
    readBlob('jobs.json', { jobs: [] }),
    wantsJobTypes ? readBlob('job-types.json', { jobTypes: [] }) : Promise.resolve(null),
  ]);
  if (!me) return res.status(401).json({ error: 'not authenticated' });
  data.jobs = data.jobs || [];

  // J6 — DARK admin read cutover. Blob (read above) stays authoritative. For the
  // ADMIN TIER only, when `supabase_read_jobs` is ON, each job's migrated fields
  // are served from the Postgres reconstruction where PG is byte-identical to
  // Blob (else that job stays on Blob); any PG error → full Blob fallback. Output
  // is provably == Blob, so this changes nothing admin sees while exercising the
  // PG read path. Phil/field/clients are NEVER touched (they keep pure Blob), and
  // the flag is OFF by default + unset in production, so prod is unchanged.
  if (isAdminRole(me.role)) {
    const overlay = await readAdminJobsWithPgOverlay({ blobJobs: data.jobs });
    data.jobs = overlay.jobs;
    recordJobsRead(overlay.diag);
  } else if (isFieldRole(me.role) || isLeadingHandRole(me.role)) {
    // J7 — DARK Phil (field) read cutover. Same parity-gated Blob-spine overlay
    // as J6, behind `supabase_read_phil_jobs` (default OFF, unset in prod), but
    // SCOPED to this worker's VISIBLE jobs (their assigned, non-draft/archived
    // jobs — the exact set the list filter below grants). PG is never read for
    // jobs they can't see, so there is no cross-worker leakage; the visibility
    // filter that follows is unchanged. Output is provably == Blob (faithful
    // jobs) or pure Blob (drift/new/error). Clients are NOT touched.
    const visibleJobIds = data.jobs
      .filter(j => (me.assignedJobIds || []).includes(j.id) && isFieldListedByDefault(j))
      .map(j => j.id);
    const overlay = await readPhilJobsWithPgOverlay({ blobJobs: data.jobs, visibleJobIds });
    data.jobs = overlay.jobs;
    recordJobsRead(overlay.diag, 'phil');
  }

  // GET — list or single
  if (req.method === 'GET') {
    const { id } = req.query || {};
    if (id) {
      const job = data.jobs.find(j => j.id === id);
      if (!job) return res.status(404).json({ error: 'job not found' });
      // Draft and archived jobs are office-only. An admin building a job can
      // open them, but they stay invisible to the field (and clients) — even
      // to a worker already assigned to the job. Reported as "not found" so
      // unpublished or retired work never leaks. publishJob() flips a draft
      // to 'active' (src/domains/jobs/client.ts); see also the list filter.
      // Draft/archived single-GET visibility now matches canManageJob: the
      // admin TIER (boss/owner/manager/office/pm/estimator) may open them, not
      // just literal 'admin' — previously an office user could edit a draft via
      // PUT (canManageJob) yet 404'd opening it here. Field/LH/clients still
      // never see draft or archived work.
      // A FINISHED (complete) job stays openable for the crew: that is how a
      // callback finds its job weeks later (docs/job-lifecycle.md). Only
      // draft and archived are office-only.
      if (
        (job.status === 'draft' && !canViewDraftJobs(me.role)) ||
        (job.status === 'archived' && !canViewArchivedJobs(me.role))
      ) {
        return res.status(404).json({ error: 'job not found' });
      }
      const canSee =
        canManageJob(me, id) ||
        (me.assignedJobIds || []).includes(id) ||
        (isClientRole(me.role) && job.clientUserId === me.id);
      if (!canSee) return res.status(403).json({ error: 'forbidden' });
      // The admin PG fast path above missed on absent/stale extras → rebuild
      // them (best-effort, never throws) from the authoritative job we just
      // read, stamped with the uploadedAt sampled BEFORE this monolith read
      // (race degrades to an extra fallback, never to stale data), so the
      // NEXT admin read skips the monolith.
      if (adminExtrasRebuild && isAdminRole(me.role)) {
        await persistAdminExtras(id, job, adminExtrasRebuild.uploadedAt, { sourceDoc: data });
      }
      // Hydrate modules + filter archived structural items unless the
      // caller passes ?includeArchived=1 (admin editor only). Mobile +
      // tradie surfaces see the live structure; archived rooms / tasks
      // disappear from their lists without ever being deleted (rigidity
      // audit R2 — archive is the universal "remove" verb).
      const includeArchived =
        req.query &&
        req.query.includeArchived === '1' &&
        canViewArchivedJobs(me.role);
      const cleaned = projectJobStructure(job, { includeArchived });
      const projected = { ...cleaned, modules: effectiveModules(job) };
      // ?withStats=1 on the single-job hub GET — run the SAME per-job stats
      // enrichment the list uses, so the hub's Status/attention card, section
      // count chips and Test&tag card read real numbers instead of undefined
      // (which used to collapse them into a fabricated "all clear"). Shared
      // helper → list + single can't drift.
      if (req.query && req.query.withStats === '1') {
        const crewCountByJob = await loadCrewCountByJob();
        const [enrichedSingle] = await enrichJobsWithStats([projected], crewCountByJob);
        return res.status(200).json({ job: redactJobForViewer(enrichedSingle, me.role) });
      }
      return res.status(200).json({ job: redactJobForViewer(projected, me.role) });
    }
    // Non-admin roles never see draft or archived jobs (office-only).
    // Admin sees every status so the Builder can list + open its own drafts.
    let visible;
    if (canViewDraftJobs(me.role) && canViewArchivedJobs(me.role)) {
      visible = data.jobs;
    } else if (isClientRole(me.role)) {
      visible = data.jobs.filter(j =>
        j.clientUserId === me.id && j.status !== 'draft' && j.status !== 'archived' && j.status !== 'complete'
      );
    } else if (req.query && req.query.scope === 'history') {
      // Fallback twin of the summary-path history search (the summary read
      // failed or is stale): same rule, same cap, same shape.
      const q = String(req.query.q || '').trim();
      const hits = q.length < 2
        ? []
        : data.jobs
            .filter((j) => isFieldOpenable(j) && jobMatchesQuery(j, q))
            .slice(0, HISTORY_SEARCH_LIMIT);
      return res.status(200).json({
        jobs: hits.map((j) => Object.assign({}, redactJobForViewer(projectJobStructure(j), me.role), { phase: jobPhase(j) })),
      });
    } else {
      visible = data.jobs.filter(j =>
        (me.assignedJobIds || []).includes(j.id) && isFieldListedByDefault(j)
      );
    }
    // Enrich with human-readable type name (cheap lookup; small list).
    // Clients/tradies can't read /api/job-types, so resolve server-side.
    let typeMap = {};
    if (jobTypesData && visible.some(j => j.type)) {
      (jobTypesData.jobTypes || []).forEach(t => { typeMap[t.id] = t.name; });
    }
    // Listing surface filters archived structural items by default.
    // The admin job-list page doesn't need them; if a future surface
    // does it can opt in (?includeArchived=1) like the single-job GET.
    const includeArchivedList =
      req.query &&
      req.query.includeArchived === '1' &&
      canViewArchivedJobs(me.role);
    let enriched = visible.map(j => {
      const base = j.type && typeMap[j.type] ? { ...j, typeName: typeMap[j.type] } : { ...j };
      const projected = projectJobStructure(base, { includeArchived: includeArchivedList });
      projected.modules = effectiveModules(j);
      return projected;
    });

    // Optional stats enrichment — used by the /jobs list page so users can scan
    // progress + open-snag count without drilling in. Opt-in via ?withStats=1
    // (one blob read per job; fine for the list-view scale).
    if (req.query && req.query.withStats === '1') {
      const crewCountByJob = await loadCrewCountByJob();
      enriched = await enrichJobsWithStats(enriched, crewCountByJob);
    }

    // #382: strip admin-only money fields for non-admin viewers (admin rows
    // pass through untouched — byte-identical for the hub/cash surfaces).
    return res.status(200).json({ jobs: enriched.map(j => redactJobForViewer(j, me.role)) });
  }

  // POST ?action=duplicate&id=<jobId> — copy a job's structure into a NEW
  // draft (#190). Fresh ids + clean state by construction: the mapper strips
  // ids/state/archived entries and the payload runs through the SAME
  // validators as create. Nothing operational is carried (no assignment,
  // evidence, snags, ITPs, hours, history).
  if (req.method === 'POST' && (req.query && req.query.action) === 'duplicate') {
    // role-literal-ok: duplication mints a job — same deliberate literal-admin gate as CREATE below
    if (me.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    const sourceId = String((req.query && req.query.id) || '');
    if (!sourceId) return res.status(400).json({ error: 'id required' });
    const source = data.jobs.find(j => j && j.id === sourceId);
    if (!source) return res.status(404).json({ error: 'job not found' });

    // Unique "<name> (copy[ n])" whose slug doesn't collide.
    let name = null;
    let jobId = null;
    for (let attempt = 1; attempt <= 50 && !jobId; attempt++) {
      const candidate = copyName(source.name, attempt);
      const slug = slugify(candidate);
      if (slug && !data.jobs.find(j => j && j.id === slug)) {
        name = candidate;
        jobId = slug;
      }
    }
    if (!jobId) return res.status(409).json({ error: 'could not find a free copy name' });

    const p = buildDuplicatePayload(source);
    const parsedGroups = validateAreaGroups(p.areaGroups, 'areaGroups');
    if (!parsedGroups.ok) return res.status(500).json({ error: 'duplicate mapping failed: ' + parsedGroups.error });
    const ri = validateTasks(p.roughInTasks, 'rt');
    if (!ri.ok) return res.status(500).json({ error: 'duplicate mapping failed: ' + ri.error });
    const fo = validateTasks(p.fitOffTasks, 'ft');
    if (!fo.ok) return res.status(500).json({ error: 'duplicate mapping failed: ' + fo.error });
    let parsedCf = [];
    if (p.customFields !== undefined) {
      const cf = validateCustomFields(p.customFields, 'customFields');
      if (!cf.ok) return res.status(500).json({ error: 'duplicate mapping failed: ' + cf.error });
      parsedCf = cf.fields;
    }
    const basics = validateJobBasics(p);
    if (!basics.ok) return res.status(500).json({ error: 'duplicate mapping failed: ' + basics.error });

    const job = {
      id: jobId,
      name,
      clientUserId: null,
      type: p.type || null,
      areaGroups: parsedGroups.groups,
      roughInTasks: ri.tasks,
      fitOffTasks: fo.tasks,
      status: 'draft',
      modules: sanitizeModules(p.modules),
      customFields: parsedCf,
      ...basics.patch,
      createdAt: new Date().toISOString(),
    };
    data.jobs.push(job);
    await writeBlob('jobs.json', data);
    await writeBlob(`jobs/${jobId}/data.json`, { dwellings: {}, snags: [], notes: [] });
    await writeBlob(`jobs/${jobId}/tags.json`, { tags: [] });
    await writeBlob(`jobs/${jobId}/temps.json`, { temps: [] });
    // J8 — best-effort structure dual-write of the duplicated job (Blob authoritative).
    await mirrorJobToPg(jobId);
    await appendAudit(jobId, {
      byUserId: me.id,
      byUsername: me.username || me.id,
      kind: 'duplicated',
      summary: `Duplicated from ${source.id} (${source.name})`,
    }).catch(() => {});
    return res.status(200).json({ job: { ...projectJobStructure(job), modules: effectiveModules(job) } });
  }

  // POST — create. FULL create stays deliberately literal-admin. One narrow,
  // flag-gated widening exists for the Phil sharpened redesign (below).
  if (req.method === 'POST') {
    // role-literal-ok: FULL job CREATE is deliberately literal-admin (documented
    // in src/lib/auth/permissions.ts + /v2/jobs/new) — widening is a product
    // decision. That decision was made, flag-dark, for ONE restricted shape:
    // a phil-surface field/leading-hand caller with `phil_sharpened` enabled
    // may create a name+code(+siteAddress, +clientName) job ("+ New job" on /phil/jobs,
    // Phil sharpened W2b). The user ratifies the widening by flipping the
    // flag (P15 governance); flag off = literal-admin, byte-identical.
    // role-literal-ok: full-body create stays literal-admin — see block above
    if (me.role !== 'admin') {
      const philCreator = isFieldRole(me.role) || isLeadingHandRole(me.role);
      if (!philCreator) return res.status(403).json({ error: 'forbidden' });
      if (!(await isFlagEnabled('phil_sharpened', me))) {
        return res.status(403).json({ error: 'forbidden' });
      }
      return handlePhilFieldCreate(req, res, me, data);
    }
    // The validation + construction + seed writes live in the shared
    // createJob lib (api/_lib/job-create.js) so won-quote conversion
    // (api/quotes.js handleConvert, #244) writes jobs through THE SAME
    // sanctioned path — there is no second raw writeBlob('jobs.json') job
    // writer anywhere. slugify / sanitizeModules / validateJobBasics are the
    // canonical copies in this module, passed in so they have one definition.
    // createdByUserId is a server-set stamp (phil field create) — never
    // client-writable, so strip it from the admin body to keep this path
    // bit-for-bit as before the stamp existed.
    const { createdByUserId: _ignoredCreatedBy, ...adminCreateBody } = req.body || {};
    // #1152: with job_code_auto on, a create with no IV number is issued the
    // next BuhlOS number; off, the options change nothing.
    const result = await createJob(data, adminCreateBody, {
      autoCode: await isFlagEnabled('job_code_auto', me),
      actor: { id: me.id, name: me.name || me.username },
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    const job = result.job;
    // #581: record Job Builder job creation in the canonical audit journal —
    // best-effort after the write, so a journal failure never affects the create.
    await appendAuditLog(
      buildJobCreatedEntry({ actor: me, job, source: 'builder' }),
    ).catch(() => {});
    return res.status(200).json({ job: { ...projectJobStructure(job), modules: effectiveModules(job) } });
  }

  // PUT — update (patch): admin OR leadingHand on that job (restricted fields)
  if (req.method === 'PUT') {
    const {
      id, name, clientUserId, type, areaGroups, status, roughInTasks, fitOffTasks,
      // Polish (brief §13 prereq): contract + claims fields drive
      // the Cash & margin rollup. Admin-only writable (per-role
      // gate runs below alongside name/type/status).
      contractValue, labourEstimate, materialEstimate,
      claimedToDate, paidToDate, oldestClaimDays,
      // #228: client + contract context — admin-only, never field-visible
      // (stripped by job-redaction.js for non-admin reads).
      clientReference, contractNotes,
      // Per-job module flags (rigidity audit R1). Admin-only.
      modules,
      // Custom fields on the Job (rigidity audit R3). Admin or LH writable.
      customFields,
      // #200: scope of work — ordered items, admin-tier writable, LH
      // read-only (redaction layer), never in field/client payloads.
      scopeOfWork,
      // Job Basics (audit C-1 / M-2 / M-3 / L-4). Admin / LH writable —
      // site address + access notes are field-needed information, LH
      // should be able to fix typos on site.
      ref, serviceM8JobId,
      siteAddress, accessNotes, parkingNotes,
      siteContactName, siteContactPhone,
      safetyNotes, inductionRequired,
      startDate, dueDate, programmedDurationDays,
      // #235: defect liability period. Admin-tier (LH-forbidden list below);
      // validated + cross-checked in validateJobBasics.
      handoverDate, defectPeriodEndsAt,
    } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id required' });
    const job = data.jobs.find(j => j.id === id);
    if (!job) return res.status(404).json({ error: 'job not found' });

    // ── Give a job with no number its number — ONCE (#1152) ────────────────
    // `{ id, issueCode: true }` and nothing else. Admin tier, job_code_auto
    // on. A job's number is never changed here: a job that already has one is
    // refused. The number is issued by BuhlOS; it can't be chosen.
    if (req.body && req.body.issueCode !== undefined) {
      if (!isAdminRole(me.role)) return res.status(403).json({ error: 'forbidden' });
      if (!(await isFlagEnabled('job_code_auto', me))) return res.status(404).json({ error: 'not found' });
      const extras = Object.keys(req.body).filter(k => k !== 'id' && k !== 'issueCode');
      if (req.body.issueCode !== true || extras.length > 0) {
        return res.status(400).json({ error: 'send only { id, issueCode: true }' });
      }
      if (typeof job.code === 'string' && job.code) {
        return res.status(409).json({ error: `this job already has a number (${job.code}) — a job number can't be changed` });
      }
      let issued;
      try {
        issued = await jobCodes.connect().issue({
          existingCodes: data.jobs.map(j => (j && typeof j.code === 'string' ? j.code : null)),
          jobId: job.id,
          actor: { id: me.id, name: me.name || me.username },
        });
      } catch (e) {
        console.error('job issue-code: no number issued', { reason: (e && e.reason) || 'unexpected' });
        return res.status(503).json({
          error: e && e.reason === 'range_exhausted'
            ? 'All the job numbers up to IV9999 are used, so this job was not given one.'
            : "Couldn't get the next job number just now. Nothing was changed — try again.",
        });
      }
      job.code = issued;
      job.updatedAt = new Date().toISOString();
      await writeBlob('jobs.json', data);
      await mirrorJobToPg(job.id);
      await appendAudit(job.id, {
        byUserId: me.id, byUsername: me.username || me.id,
        kind: 'edited', summary: `Job number ${issued} issued by BuhlOS`,
      }).catch(() => {});
      return res.status(200).json({ job: { ...projectJobStructure(job), modules: effectiveModules(job) } });
    }

    /** 'job.closed' | 'job.reopened' when this PUT crossed the finish line — journalled after the write. */
    let lifecycleJournal = null;

    // Permission: admin OR leadingHand on this specific job — plus ONE narrow
    // field path. Owner ruling 2026-08-31 ("anyone can add jobs and should be
    // able to edit the name"): the phil_sharpened field CREATE (POST above)
    // lets a worker mint a job, so a field worker must be able to fix a job's
    // name from the same phone.
    //
    // Scope = the ALL-JOBS-ACCESS model (auth.js requireAuth/canWrite,
    // day-pulse.js, time-entries.js): a field worker may VIEW and WORK every
    // active job — assignment no longer scopes staff visibility. So the field
    // rename matches what the job page actually offers: the "Wrong job name?
    // Fix it" row is gated by phil_sharpened alone (canFixName), NOT by
    // assignment, and is shown on every job the worker can open. The old gate
    // ALSO required `assignedJobIds.includes(id)`, so on any job the worker
    // didn't create the row appeared but Save 403'd — a dead end ("can't edit
    // jobs on the mobile app"). The gate now matches the row: field tier + the
    // flag + a field-VISIBLE job (draft/archived/complete stay office-only —
    // a field worker can't open them, and a crafted PUT must not reach them).
    // NAME ONLY: any other field in the body is refused, so the admin/LH write
    // surface is untouched. Flag off ⇒ byte-identical old policy (field PUT
    // 403s exactly as before).
    let fieldNameOnly = false;
    if (!canManageJob(me, id)) {
      const fieldVisible = isFieldOpenable(job);
      const philRenamer =
        isFieldRole(me.role) &&
        fieldVisible &&
        (await isFlagEnabled('phil_sharpened', me));
      if (!philRenamer) return res.status(403).json({ error: 'forbidden' });
      const extras = Object.keys(req.body || {}).filter(k => k !== 'id' && k !== 'name');
      if (extras.length > 0 || name === undefined) {
        return res.status(403).json({ error: 'field can only fix the job name' });
      }
      fieldNameOnly = true;
    }

    // Snapshot the fields we'll audit before any mutation runs. We compare
    // shallow values (name, status, type, clientUserId, modules, custom-
    // fields length, area-group count, task count) — enough to produce a
    // useful "renamed", "archived 2 areas", "tasks +1/-0" entry without
    // bloating the audit blob with full JSON diffs.
    const _before = {
      name: job.name,
      status: job.status,
      type: job.type,
      clientUserId: job.clientUserId,
      modulesJson: JSON.stringify(effectiveModules(job)),
      customFieldsLen: (job.customFields || []).length,
      areaGroupsCount: (job.areaGroups || []).length,
      areasCount: (job.areaGroups || []).reduce((s, g) => s + ((g.areas || []).length), 0),
      areasArchivedCount: (job.areaGroups || []).reduce((s, g) =>
        s + ((g.areas || []).filter(a => a.archived).length) + (g.archived ? 1 : 0), 0),
      roughInTasksCount: (job.roughInTasks || []).length,
      fitOffTasksCount:  (job.fitOffTasks  || []).length,
      // Basics — tracked so the audit can show "address changed" etc.
      basicsJson: JSON.stringify({
        ref: job.ref || '', siteAddress: job.siteAddress || '',
        clientName: job.clientName || '',
        startDate: job.startDate || '', dueDate: job.dueDate || '',
        siteContactName: job.siteContactName || '',
        siteContactPhone: job.siteContactPhone || '',
        inductionRequired: !!job.inductionRequired,
      }),
      // #235: handover / defect-period dates — tracked separately so we can
      // emit the dedicated job.handover_set / .cleared canonical-journal verbs.
      handoverDate: job.handoverDate || '',
      defectPeriodEndsAt: job.defectPeriodEndsAt || '',
    };

    // leadingHand may only patch areaGroups, roughInTasks, fitOffTasks,
    // clientUserId, the job basics — and, since the owner ruling 2026-08-31
    // (whoever can add a job can fix its name), the NAME. Money / modules /
    // scope / status / type / DLP dates stay admin-tier. Tier-aware so every
    // LH alias (lh / leadinghand / leading-hand) is held to the restriction —
    // a literal 'leadingHand' check let an aliased LH (who still passes
    // canManageJob) edit money + module fields.
    if (isLeadingHandRole(me.role)) {
      if (type !== undefined || status !== undefined ||
          contractValue !== undefined || labourEstimate !== undefined ||
          materialEstimate !== undefined || claimedToDate !== undefined ||
          paidToDate !== undefined || oldestClaimDays !== undefined ||
          clientReference !== undefined || contractNotes !== undefined ||
          // #235: handover / defect-period dates are an admin-tier decision.
          handoverDate !== undefined || defectPeriodEndsAt !== undefined ||
          modules !== undefined || scopeOfWork !== undefined) {
        return res.status(403).json({ error: 'leadingHand cannot change job money, module or scope fields' });
      }
    }

    // Module flags — admin-only patch (LH check above blocks LH). Merge
    // over the existing set so a partial PUT doesn't wipe other modules.
    if (modules !== undefined) {
      job.modules = sanitizeModules({ ...effectiveModules(job), ...modules });
    }

    // Custom fields — full replacement. Caller sends the new array (or
    // an empty array to clear). Validated as a whole; partial-merge is
    // a UI concern, not API responsibility.
    if (customFields !== undefined) {
      const cf = validateCustomFields(customFields, 'customFields');
      if (!cf.ok) return res.status(400).json({ error: cf.error });
      job.customFields = cf.fields;
    }

    // #200: scope of work — full-array replacement, validated as a whole
    // (the customFields precedent). Order is normalised server-side so
    // reorders can't leave collisions; empty array clears honestly.
    if (scopeOfWork !== undefined) {
      const sw = validateScopeOfWork(scopeOfWork);
      if (!sw.ok) return res.status(400).json({ error: sw.error });
      job.scopeOfWork = sw.items;
    }

    // Job Basics — assign any of the validated fields the caller provided.
    // Field-by-field so a PUT with just { id, siteAddress: '...' } only
    // touches that one slot.
    const basicsPatch = validateJobBasics(req.body || {});
    if (!basicsPatch.ok) return res.status(400).json({ error: basicsPatch.error });
    // #235 audit: validateJobBasics only cross-checks the DLP dates when BOTH
    // arrive in the same patch — a partial PUT setting just one could leave
    // defectPeriodEndsAt before the STORED handoverDate. Enforce the EFFECTIVE
    // (stored + patch) ordering whenever a PUT touches either DLP date. Clearing
    // a date ('') drops the constraint.
    {
      const p = basicsPatch.patch;
      const touchedDlp = p.handoverDate !== undefined || p.defectPeriodEndsAt !== undefined;
      const effHandover = p.handoverDate !== undefined ? p.handoverDate : job.handoverDate;
      const effEnd = p.defectPeriodEndsAt !== undefined ? p.defectPeriodEndsAt : job.defectPeriodEndsAt;
      if (touchedDlp && effHandover && effEnd && effEnd < effHandover) {
        return res.status(400).json({ error: 'defectPeriodEndsAt must be on or after handoverDate' });
      }
    }
    Object.assign(job, basicsPatch.patch);

    // Polish (brief §13 prereq): contract + claims numeric fields.
    // null clears; numbers persist. Negative values rejected.
    const moneyFields = { contractValue, labourEstimate, materialEstimate,
                          claimedToDate, paidToDate, oldestClaimDays };
    for (const [k, v] of Object.entries(moneyFields)) {
      if (v === undefined) continue;
      if (v === null) { delete job[k]; continue; }
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        return res.status(400).json({ error: `${k} must be a non-negative number or null` });
      }
      job[k] = n;
    }

    // #228: client + contract text — admin-only (LH blocked above). Trimmed
    // (trim keeps internal newlines); empty/null clears the field.
    if (clientReference !== undefined) {
      const v = clientReference === null ? '' : String(clientReference).trim();
      if (v === '') delete job.clientReference;
      else job.clientReference = v.slice(0, 200);
    }
    if (contractNotes !== undefined) {
      const v = contractNotes === null ? '' : String(contractNotes).trim();
      if (v === '') delete job.contractNotes;
      else job.contractNotes = v.slice(0, 4000);
    }

    if (name !== undefined) {
      if (!name || typeof name !== 'string' || !name.trim())
        return res.status(400).json({ error: 'name must be a non-empty string' });
      job.name = name.trim();
    }
    if (clientUserId !== undefined) job.clientUserId = clientUserId || null;
    if (status !== undefined) {
      // #383: any string used to become a job status (the deleted legacy
      // builder offered 'paused'); one out-of-enum row breaks strict list
      // parsers. Transition RULES stay with #349 — this is the enum gate.
      if (!VALID_JOB_STATUS.has(status)) {
        return res.status(400).json({
          error: 'status must be one of: ' + [...VALID_JOB_STATUS].join(', '),
        });
      }
      // Lifecycle stamps (docs/job-lifecycle.md): finishing a job records
      // WHEN — that date starts the crew's callback window and is what history
      // asks first. Reopening records that too. Both are additive; a re-finish
      // moves completedAt forward (the window restarts) and the journal keeps
      // every earlier date. Nothing else on the job is touched.
      const stamps = lifecycleStamps(job, status, new Date().toISOString());
      if (stamps) {
        if (stamps.completedAt) {
          job.completedAt = stamps.completedAt;
          job.completedByUserId = me.id;
        }
        if (stamps.reopenedAt) job.reopenedAt = stamps.reopenedAt;
        lifecycleJournal = stamps.journal;
      }
      job.status = status;
    }

    if (type !== undefined) {
      if (type !== null) {
        const jtData = await readBlob('job-types.json', { jobTypes: [] });
        const typeExists = (jtData.jobTypes || []).some(t => t.id === type);
        if (!typeExists) return res.status(400).json({ error: 'type not found in job-types.json' });
      }
      job.type = type;
    }

    if (areaGroups !== undefined) {
      const parsed = validateAreaGroups(areaGroups, 'areaGroups');
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      // Merge: preserve existing ids for groups/areas already on the job,
      // only generate new ids for newly-added entries (matched by name).
      // Also preserve per-area override task IDs so renaming a task doesn't
      // erase recorded progress (same name → same id).
      const existingGroupsByName = {};
      for (const eg of (job.areaGroups || [])) {
        existingGroupsByName[eg.name] = eg;
      }
      // Per-area override task lists. Remap live tasks by name (rename keeps the
      // id → progress survives), then re-append archived stored override tasks
      // the payload omitted (#377 retention discipline, mirroring the job-level
      // + area paths). If the payload carries no live tasks we still surface any
      // surviving archived overrides so a structure edit can't silently drop
      // them; only a genuinely empty override (no live, no archived) clears.
      const preserveTaskIds = (existingArr, newArr) => {
        const hasNew = Array.isArray(newArr) && newArr.length > 0;
        const mapped = [];
        if (hasNew) {
          const byName = {};
          for (const t of (existingArr || [])) byName[t.name] = t;
          for (const t of newArr) {
            mapped.push({
              id: (byName[t.name] && byName[t.name].id) ? byName[t.name].id : t.id,
              name: t.name,
            });
          }
        }
        const liveNames = new Set(mapped.map(t => t.name));
        for (const et of (existingArr || [])) {
          if (et && et.archived && !liveNames.has(et.name)) mapped.push(et);
        }
        return mapped.length ? mapped : undefined;
      };
      // Carry server-owned structural metadata (#578). archived state, sort
      // `order` and `customFields` are NOT part of the editable structure the
      // builder round-trips, so the remap (which rebuilds each entry) must
      // preserve them or the PUT silently drops them. Prefer the (validated)
      // payload value, else the stored entry. Note: a structure PUT can never
      // silently UN-archive — un/re-archive is the bulk-edit path's job — so a
      // matched entry that is archived on disk stays archived.
      const carryMeta = (out, payloadEntry, existingEntry) => {
        const arch = (payloadEntry && payloadEntry.archived) ? payloadEntry
          : (existingEntry && existingEntry.archived) ? existingEntry : null;
        if (arch) {
          out.archived = true;
          if (arch.archivedAt) out.archivedAt = arch.archivedAt;
          if (arch.archivedBy) out.archivedBy = arch.archivedBy;
        }
        const order = (payloadEntry && typeof payloadEntry.order === 'number') ? payloadEntry.order
          : (existingEntry && typeof existingEntry.order === 'number') ? existingEntry.order : undefined;
        if (typeof order === 'number' && Number.isFinite(order)) out.order = order;
        const cf = (payloadEntry && payloadEntry.customFields !== undefined) ? payloadEntry.customFields
          : (existingEntry ? existingEntry.customFields : undefined);
        if (cf !== undefined) out.customFields = cf;
        // AI provenance (#206 rooms→areas bridge). aiSourceId + provenance are
        // server-owned metadata the builder form doesn't round-trip, so — like
        // archived/order/customFields — the remap must re-attach them from the
        // matched stored entry or a structure PUT silently strips the link back
        // to the plan room (and breaks accept idempotency). Prefer the payload
        // value if it carries one, else the stored entry's.
        const aiSourceId = (payloadEntry && payloadEntry.aiSourceId) ? payloadEntry.aiSourceId
          : (existingEntry && existingEntry.aiSourceId) ? existingEntry.aiSourceId : undefined;
        if (aiSourceId) out.aiSourceId = aiSourceId;
        const provenance = (payloadEntry && payloadEntry.provenance !== undefined) ? payloadEntry.provenance
          : (existingEntry ? existingEntry.provenance : undefined);
        if (provenance !== undefined) out.provenance = provenance;
        return out;
      };

      job.areaGroups = parsed.groups.map(g => {
        const existing = existingGroupsByName[g.name];
        const groupId = (existing && existing.id) ? existing.id : g.id;
        const existingAreasByName = {};
        for (const ea of (existing ? existing.areas : [])) {
          existingAreasByName[ea.name] = ea;
        }
        const payloadAreaNames = new Set(g.areas.map(a => a.name));
        const areas = g.areas.map(a => {
          const ea = existingAreasByName[a.name];
          const out = { id: (ea && ea.id) ? ea.id : a.id, name: a.name };
          if (a.spaceType) out.spaceType = a.spaceType;
          // Per-area overrides: preserve task ids by name where possible.
          const newRough = preserveTaskIds(ea && ea.roughInTasks, a.roughInTasks);
          if (newRough && newRough.length) out.roughInTasks = newRough;
          const newFit = preserveTaskIds(ea && ea.fitOffTasks, a.fitOffTasks);
          if (newFit && newFit.length) out.fitOffTasks = newFit;
          return carryMeta(out, a, ea);
        });
        // Retention (#578): an ARCHIVED area the payload omits is NOT a delete —
        // the builder freezes + strips areaGroups for jobs with archived
        // structure, so it can't send them; a direct PUT must not destroy them.
        // Re-append archived stored areas the payload didn't carry, intact.
        if (existing) {
          for (const ea of (existing.areas || [])) {
            if (ea && ea.archived && !payloadAreaNames.has(ea.name)) areas.push(ea);
          }
        }
        return carryMeta({ id: groupId, name: g.name, areas }, g, existing);
      });

      // Retention (#578): re-append ARCHIVED stored groups the payload omitted,
      // intact — same reasoning as archived areas above.
      {
        const payloadGroupNames = new Set(parsed.groups.map(g => g.name));
        for (const eg of Object.values(existingGroupsByName)) {
          if (eg && eg.archived && !payloadGroupNames.has(eg.name)) job.areaGroups.push(eg);
        }
      }

      // Invariant guard at the PERSISTED-OUTPUT boundary, not just the incoming
      // payload. The name-based id remap above reuses an existing area's id for
      // every input area matched by name, so two input areas that share a name
      // collapse onto ONE id even when the SUBMITTED ids were distinct (and so
      // passed validateAreaGroups). Re-run the SAME live-area-id uniqueness check
      // on the FINAL job.areaGroups before writeBlob and reject (400, no write)
      // if the merge produced a duplicate — the whole Phil + task-state stack
      // keys on a unique live areaId (dwellings[areaId], /api/task-toggle target,
      // the Phil area selector's first-match find, the canonical task index).
      const dupAfterRemap = findDuplicateLiveAreaId(job.areaGroups);
      if (dupAfterRemap) {
        return res.status(400).json({ error: `areaGroups duplicate live area id after merge: ${dupAfterRemap}` });
      }
    }

    // Retention (#578 discipline, extended to job-level tasks for #377): an
    // ARCHIVED stored job-level task the payload omits is NOT a delete. The
    // builder now renders archived job-level tasks as read-only rows and
    // strips them from the editable payload, so a structure PUT carries only
    // the LIVE tasks; the server is the retention authority. Re-append any
    // archived stored task whose name the (validated, name-remapped) payload
    // doesn't carry — intact. A matched LIVE task still renames/reorders; a
    // structure PUT must never silently un-archive OR delete an archived
    // job-level task.
    const reappendArchivedTasks = (existingArr, mappedTasks) => {
      const payloadNames = new Set(mappedTasks.map(t => t.name));
      for (const et of (existingArr || [])) {
        if (et && et.archived && !payloadNames.has(et.name)) mappedTasks.push(et);
      }
      return mappedTasks;
    };

    // Patch roughInTasks — preserve existing IDs for tasks matched by name
    if (roughInTasks !== undefined) {
      const v = validateTasks(roughInTasks, 'rt');
      if (!v.ok) return res.status(400).json({ error: v.error });
      const existingByName = {};
      for (const t of (job.roughInTasks || [])) existingByName[t.name] = t;
      const mapped = v.tasks.map(t => ({
        id: (existingByName[t.name] && existingByName[t.name].id) ? existingByName[t.name].id : t.id,
        name: t.name,
      }));
      job.roughInTasks = reappendArchivedTasks(job.roughInTasks, mapped);
    }

    // Patch fitOffTasks — preserve existing IDs for tasks matched by name
    if (fitOffTasks !== undefined) {
      const v = validateTasks(fitOffTasks, 'ft');
      if (!v.ok) return res.status(400).json({ error: v.error });
      const existingByName = {};
      for (const t of (job.fitOffTasks || [])) existingByName[t.name] = t;
      const mapped = v.tasks.map(t => ({
        id: (existingByName[t.name] && existingByName[t.name].id) ? existingByName[t.name].id : t.id,
        name: t.name,
      }));
      job.fitOffTasks = reappendArchivedTasks(job.fitOffTasks, mapped);
    }

    await writeBlob('jobs.json', data);

    // J8 — best-effort structure dual-write of the edited job (Blob authoritative;
    // dark behind supabase_dual_write_jobs; never throws into this handler).
    await mirrorJobToPg(job.id);

    // Audit log (rigidity audit R5). One entry per meaningful field
    // change. Fire-and-forget — a logging failure must never block the
    // response or roll back the mutation.
    try {
      const _now = {
        name: job.name,
        status: job.status,
        type: job.type,
        clientUserId: job.clientUserId,
        modulesJson: JSON.stringify(effectiveModules(job)),
        customFieldsLen: (job.customFields || []).length,
        areaGroupsCount: (job.areaGroups || []).length,
        areasCount: (job.areaGroups || []).reduce((s, g) => s + ((g.areas || []).length), 0),
        areasArchivedCount: (job.areaGroups || []).reduce((s, g) =>
          s + ((g.areas || []).filter(a => a.archived).length) + (g.archived ? 1 : 0), 0),
        roughInTasksCount: (job.roughInTasks || []).length,
        fitOffTasksCount:  (job.fitOffTasks  || []).length,
        basicsJson: JSON.stringify({
          ref: job.ref || '', siteAddress: job.siteAddress || '',
          clientName: job.clientName || '',
          startDate: job.startDate || '', dueDate: job.dueDate || '',
          siteContactName: job.siteContactName || '',
          siteContactPhone: job.siteContactPhone || '',
          inductionRequired: !!job.inductionRequired,
        }),
        handoverDate: job.handoverDate || '',
        defectPeriodEndsAt: job.defectPeriodEndsAt || '',
      };
      const audits = [];
      if (_before.name !== _now.name) {
        audits.push({ kind: 'rename', summary: `Renamed "${_before.name}" → "${_now.name}"`, before: _before.name, after: _now.name });
      }
      if (_before.status !== _now.status) {
        audits.push({ kind: 'status', summary: `Status ${_before.status || 'active'} → ${_now.status || 'active'}` });
      }
      if (_before.type !== _now.type) {
        audits.push({ kind: 'type', summary: `Type ${_before.type || '—'} → ${_now.type || '—'}` });
      }
      if (_before.clientUserId !== _now.clientUserId) {
        audits.push({ kind: 'client', summary: `Client link ${_before.clientUserId || '—'} → ${_now.clientUserId || '—'}` });
      }
      if (_before.modulesJson !== _now.modulesJson) {
        audits.push({ kind: 'modules', summary: 'Module flags changed', before: JSON.parse(_before.modulesJson), after: JSON.parse(_now.modulesJson) });
      }
      if (_before.customFieldsLen !== _now.customFieldsLen) {
        audits.push({ kind: 'custom-fields', summary: `Custom fields ${_before.customFieldsLen} → ${_now.customFieldsLen}` });
      }
      const areaDelta = _now.areasCount - _before.areasCount;
      const grpDelta  = _now.areaGroupsCount - _before.areaGroupsCount;
      const archDelta = _now.areasArchivedCount - _before.areasArchivedCount;
      if (areaDelta !== 0 || grpDelta !== 0 || archDelta !== 0) {
        const bits = [];
        if (grpDelta)  bits.push(`${grpDelta > 0 ? '+' : ''}${grpDelta} area group${Math.abs(grpDelta) === 1 ? '' : 's'}`);
        if (areaDelta) bits.push(`${areaDelta > 0 ? '+' : ''}${areaDelta} area${Math.abs(areaDelta) === 1 ? '' : 's'}`);
        if (archDelta) bits.push(`${archDelta > 0 ? '+' : ''}${archDelta} archived`);
        audits.push({ kind: 'structure', summary: bits.join(' · ') });
      }
      const rDelta = _now.roughInTasksCount - _before.roughInTasksCount;
      const fDelta = _now.fitOffTasksCount  - _before.fitOffTasksCount;
      if (rDelta !== 0) audits.push({ kind: 'rough-tasks', summary: `Rough-in tasks ${_before.roughInTasksCount} → ${_now.roughInTasksCount}` });
      if (fDelta !== 0) audits.push({ kind: 'fit-tasks',   summary: `Fit-off tasks ${_before.fitOffTasksCount} → ${_now.fitOffTasksCount}` });
      if (_before.basicsJson !== _now.basicsJson) {
        audits.push({
          kind: 'basics',
          summary: 'Updated job basics (client / address / dates / contact / safety)',
          before: JSON.parse(_before.basicsJson),
          after: JSON.parse(_now.basicsJson),
        });
      }
      for (const a of audits) {
        await appendAudit(job.id, {
          byUserId: me.id, byUsername: me.username,
          kind: a.kind, summary: a.summary,
          before: a.before, after: a.after,
        });
      }

      // #235: handover / defect-period change → a dedicated canonical-journal
      // verb so the cross-job activity feed shows "set/cleared the handover
      // date" plainly. job.handover_set fires whenever either date changes and
      // a handover date remains; job.handover_cleared fires when the handover
      // date is removed. Best-effort after the write (mirrors job.created).
      const handoverChanged =
        _before.handoverDate !== _now.handoverDate ||
        _before.defectPeriodEndsAt !== _now.defectPeriodEndsAt;
      if (handoverChanged) {
        const cleared = !_now.handoverDate;
        await appendAuditLog({
          action: cleared ? 'job.handover_cleared' : 'job.handover_set',
          actorId: me.id,
          actorName: me.username || me.name || '',
          actorRole: me.role || null,
          jobId: job.id,
          targetType: 'job',
          targetId: job.id,
          summary: cleared
            ? `${me.username || 'someone'} cleared the handover date on ${job.name}`.slice(0, 240)
            : `${me.username || 'someone'} set ${job.name} handover ${_now.handoverDate}${_now.defectPeriodEndsAt ? ` — defects to ${_now.defectPeriodEndsAt}` : ''}`.slice(0, 240),
          metadata: {
            handoverDate: _now.handoverDate || null,
            defectPeriodEndsAt: _now.defectPeriodEndsAt || null,
          },
        }).catch(() => {});
      }
      // Lifecycle verbs in the cross-job journal (the audit actions #349 left
      // registered): the durable answer to "when was it finished, by whom,
      // was it reopened?" — queryable by targetId long after the per-job
      // audit blob has trimmed. Best-effort after the write.
      if (lifecycleJournal) {
        const closed = lifecycleJournal === 'job.closed';
        await appendAuditLog({
          action: lifecycleJournal,
          actorId: me.id,
          actorName: me.username || me.name || '',
          actorRole: me.role || null,
          jobId: job.id,
          targetType: 'job',
          targetId: job.id,
          summary: (closed
            ? `${me.username || 'someone'} marked ${job.name} finished`
            : `${me.username || 'someone'} reopened ${job.name} (${job.status})`).slice(0, 240),
          metadata: {
            fromStatus: _before.status || 'active',
            toStatus: job.status,
            completedAt: job.completedAt || null,
            reopenedAt: job.reopenedAt || null,
          },
        }).catch(() => {});
      }
    } catch (e) { console.warn('job audit write failed', e); }

    // PUT mutations should return the *complete* server-side view so
    // admin editors get archived rows back too — they want to see what
    // they just archived. Mobile-facing GETs filter via the default.
    // The field name-only path gets the REDACTED live view instead — the
    // same shape its GETs see (no archived rows, no office-only fields).
    if (fieldNameOnly) {
      return res.status(200).json({
        job: redactJobForViewer(
          { ...projectJobStructure(job), modules: effectiveModules(job) },
          me.role,
        ),
      });
    }
    return res.status(200).json({ job: { ...projectJobStructure(job, { includeArchived: true }), modules: effectiveModules(job) } });
  }

  // DELETE — remove an automated QA/test job (admin only).
  //
  // Deliberately NARROW: this is test-data hygiene, not a general job
  // delete. The guard (api/_lib/test-data.js) refuses anything whose name
  // lacks a QA prefix (SMOKE_TEST_/STRESS_TEST_/QA_SEED_) — real jobs are
  // never deletable through this path; archive them instead. Only
  // explicitly parked (draft) or archived jobs are accepted — anything
  // else (active/complete/on_hold/missing status) is still field-visible
  // per the GET list gate above, which also protects the one
  // allowed-Active fixture QA_SEED_FIELD_ACTIVE_JOB the field smoke
  // depends on. See docs/testing/Test-Data-Rules.md.
  //
  // Removes the jobs.json row plus the canonical per-job blobs
  // (jobs/<id>/data.json, tags.json, audit.json) best-effort. Generated
  // smoke jobs never get other per-job blobs (the smoke is non-mutating
  // beyond the builder round-trip), and ids may linger in users.json
  // assignedJobIds — consumers resolve against the live jobs list, so a
  // dangling id is inert. No cascade beyond that is attempted or implied.
  //
  // Accepts ONE id or a comma-separated batch (`?id=a,b,c`). The batch
  // form exists because back-to-back single deletes are not safe with
  // this storage model: each request is a read-modify-write of the whole
  // jobs.json, and a follow-up request can land on another function
  // instance whose read (cached up to BLOB_TTL_MS, plus Vercel Blob's
  // multi-second post-put propagation lag — see writeBlob in _lib/blob.js)
  // predates the previous write, silently resurrecting the just-deleted
  // row. A batch is ONE read and ONE write, so the cleanup card sends a
  // single request no matter how many parked test jobs it clears.
  if (req.method === 'DELETE') {
    // Job DELETE (test-data purge) stays literal-admin like the create gate —
    // EXCEPT the owner, whose own cleanup card a literal check used to 403.
    // Office/PM/field/LH remain refused; the eligibility guard below (QA name
    // prefix + draft/archived only) is the real protection.
    // role-literal-ok: deliberate literal-admin + owner-tier widening, mirroring the create gate
    if (me.role !== 'admin' && !isOwnerRole(me.role)) return res.status(403).json({ error: 'forbidden' });
    const { id } = req.query || {};
    if (!id) return res.status(400).json({ error: 'id required' });
    const ids = String(id).split(',').map(s => s.trim()).filter(Boolean);
    if (ids.length === 0) return res.status(400).json({ error: 'id required' });

    const refusalMessage = (job, eligibility) => {
      if (!job) return 'job not found';
      return eligibility.reason === 'live'
        ? 'job is still live — park it to draft (unpublish) before deleting'
        : 'only automated test jobs (SMOKE_TEST_ / STRESS_TEST_ / QA_SEED_) can be deleted';
    };

    const deletable = [];
    const refused = [];
    for (const one of ids) {
      const job = data.jobs.find(j => j.id === one);
      const eligibility = job ? testJobDeleteEligibility(job) : { ok: false };
      if (job && eligibility.ok) deletable.push(job);
      else refused.push({ id: one, error: refusalMessage(job, eligibility) });
    }

    // Single-id callers keep the original strict contract (404 unknown,
    // 400 ineligible, 200 { ok, deletedId }) so curl/scripted use stays
    // simple. The batch form reports per-id outcomes instead of failing
    // the whole request because one id was already gone.
    if (ids.length === 1 && refused.length === 1) {
      const status = refused[0].error === 'job not found' ? 404 : 400;
      return res.status(status).json({ error: refused[0].error });
    }

    if (deletable.length > 0) {
      const dropIds = new Set(deletable.map(j => j.id));
      data.jobs = data.jobs.filter(j => !dropIds.has(j.id));
      await writeBlob('jobs.json', data);

      // #355: the per-job audit blob dies with the job, so BEFORE we erase it,
      // write a durable tombstone to the cross-surface journal capturing
      // who/when/jobId/summary. Written with { blocking: true } — the erase
      // must not outrun the tombstone. Append-before-erase means a journal
      // write failure throws here (500) with the audit.json still intact, so
      // the trail is never lost; the caller retries. The jobs.json row is
      // already gone, but the tombstone (or the surviving per-job blob on a
      // throw) preserves the record either way.
      try {
        for (const job of deletable) {
          await appendAuditLog(
            {
              action: 'job.deleted',
              actorId: me.id,
              actorName: me.username || me.name || 'someone',
              actorRole: me.role || null,
              jobId: job.id,
              targetType: 'job',
              targetId: job.id,
              summary: `test job deleted — "${job.name}" (${job.status})`.slice(0, 240),
              metadata: { name: job.name, status: job.status, reason: 'test-data-cleanup' },
            },
            { blocking: true }
          );
        }
      } catch (err) {
        // Server-side detail only; the caller gets a generic 503 (no storage
        // internals leaked) and the per-job audit blob is still intact.
        console.error('job-delete tombstone failed — aborting erase', err && err.message);
        return res.status(503).json({ error: 'audit write failed — job not deleted' });
      }

      // Tombstone landed. Now sweep the per-job blobs best-effort (deleteBlob
      // already swallows + logs failures). Sweeping after the single jobs.json
      // write keeps the jobs document the only read-modify-write in the request.
      for (const job of deletable) {
        await deleteBlob(`jobs/${job.id}/data.json`);
        await deleteBlob(`jobs/${job.id}/tags.json`);
        await deleteBlob(`jobs/${job.id}/audit.json`);
      }

      for (const job of deletable) {
        console.log(`test job deleted: ${job.id} ("${job.name}") by ${me.username || me.id}`);
      }
    }

    if (ids.length === 1) {
      return res.status(200).json({ ok: true, deletedId: ids[0] });
    }
    return res.status(200).json({
      ok: true,
      deleted: deletable.map(j => j.id),
      refused,
    });
  }

  res.status(405).end();
};

// #154: capture any error that ESCAPES the handler above (its internal
// try/catches stay the primary handling) — journal + 500. Signature unchanged.
const { withErrorCapture } = require('./_lib/error-wrap');
module.exports = withErrorCapture(module.exports, 'jobs');

// #373: expose the ONE scope-of-work validator so api/contract-extractions.js
// (accepting an AI-proposed obligation into job.scopeOfWork) runs the exact
// caps / id / order rules of the #200 PUT above — same validation, not a
// parallel copy. Attached to the wrapped export; the handler signature is
// untouched.
module.exports.validateScopeOfWork = validateScopeOfWork;
