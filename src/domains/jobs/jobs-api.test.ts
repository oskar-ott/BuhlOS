import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Integration tests for api/jobs.js. These exercise the real serverless
 * handler with signed sessions and an in-memory Vercel Blob replacement.
 */
const requireFromHere = createRequire(import.meta.url);
const blobPath = requireFromHere.resolve("../../../api/_lib/blob.js");
const authPath = requireFromHere.resolve("../../../api/_lib/auth.js");
const jobsPath = requireFromHere.resolve("../../../api/jobs.js");
const auditPath = requireFromHere.resolve("../../../api/_lib/job-audit.js");

let blob: Map<string, unknown>;
let writeBlobMock: ReturnType<typeof vi.fn>;
let uploadedAtMock: ReturnType<typeof vi.fn>;
let auth: { signSession: (payload: Record<string, unknown>) => string };
let handler: (req: Record<string, unknown>, res: ReturnType<typeof createRes>) => Promise<unknown>;

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function createRes() {
  return {
    statusCode: 200,
    body: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    setHeader() {
      return this;
    },
    end() {
      return this;
    },
  };
}

function cookieFor(userId: string, role: string): string {
  return `buhl_session=${auth.signSession({
    userId,
    role,
    exp: Date.now() + 60_000,
  })}`;
}

async function call({
  method,
  userId,
  role,
  query = {},
  body,
}: {
  method: string;
  userId: string;
  role: string;
  query?: Record<string, string>;
  body?: unknown;
}) {
  const res = createRes();
  await handler(
    {
      method,
      query,
      body,
      headers: { cookie: cookieFor(userId, role) },
    },
    res
  );
  return res;
}

beforeEach(() => {
  process.env.SESSION_SECRET = "test-session-secret-long-enough";
  blob = new Map<string, unknown>([
    [
      "users.json",
      {
        users: [
          { id: "u_admin", username: "admin", role: "admin", assignedJobIds: [] },
          { id: "u_owner", username: "owner", role: "owner", assignedJobIds: [] },
          {
            id: "u_field",
            username: "sparky",
            role: "electrician",
            assignedJobIds: ["job-active", "job-draft", "job-archived"],
          },
          {
            id: "u_office",
            username: "office",
            role: "office",
            assignedJobIds: [],
          },
          { id: "u_client", username: "builder", role: "client", assignedJobIds: [] },
          {
            id: "u_lh",
            username: "lead",
            role: "lh",
            assignedJobIds: ["job-active"],
          },
        ],
      },
    ],
    [
      "jobs.json",
      {
        jobs: [
          {
            id: "job-active",
            name: "Active",
            status: "active",
            clientUserId: "u_client",
            contractValue: 120000,
            labourEstimate: 40000,
            materialEstimate: 30000,
            claimedToDate: 50000,
            paidToDate: 45000,
            oldestClaimDays: 12,
            // #228: client + contract commercial context (admin-tier only).
            clientReference: "PO-7788",
            contractNotes: "Net 30. Excludes after-hours work.",
            scopeOfWork: [
              { id: "sw_1", title: "Supply and install DB-1", detail: "Incl. testing", order: 0 },
            ],
            areaGroups: [
              {
                id: "group-a",
                name: "Group A",
                areas: [
                  { id: "area-current", name: "Current area" },
                  { id: "area-archived", name: "Archived area", archived: true },
                ],
              },
            ],
          },
          { id: "job-draft", name: "Draft", status: "draft" },
          { id: "job-archived", name: "Archived", status: "archived" },
        ],
      },
    ],
  ]);

  delete requireFromHere.cache[authPath];
  delete requireFromHere.cache[jobsPath];
  delete requireFromHere.cache[requireFromHere.resolve("../../../api/_lib/job-redaction.js")];
  delete requireFromHere.cache[auditPath];
  // The jobs-summary fast path reads flags + the summary through the injected
  // blob mock; re-require feature-flags so its top-level readBlob binding picks
  // up the mock (jobs-summary lazy-requires blob, so it needs no busting).
  delete requireFromHere.cache[requireFromHere.resolve("../../../api/_lib/feature-flags.js")];
  delete requireFromHere.cache[requireFromHere.resolve("../../../api/_lib/jobs-summary.js")];
  delete requireFromHere.cache[requireFromHere.resolve("../../../api/_lib/job-detail-projection.js")];
  // #581: POST create now appends to the canonical audit journal; audit-log.js
  // binds readBlob/writeBlob at load, so re-require it against the fresh mock.
  delete requireFromHere.cache[requireFromHere.resolve("../../../api/_lib/audit-log.js")];
  requireFromHere.cache[blobPath] = {
    id: blobPath,
    filename: blobPath,
    loaded: true,
    exports: {
      readBlob: vi.fn(async (key: string, fallback: unknown) =>
        blob.has(key) ? clone(blob.get(key)) : fallback
      ),
      // The stats cards read their optional files with this (a missing file
      // answers null, no listing) — api/jobs.js readOptional.
      readBlobIfPresent: vi.fn(async (key: string) => (blob.has(key) ? clone(blob.get(key)) : null)),
      writeBlob: (writeBlobMock = vi.fn(async (key: string, data: unknown) => {
        blob.set(key, clone(data));
      })),
      deleteBlob: vi.fn(async (key: string) => {
        blob.delete(key);
      }),
      setNoCache: vi.fn(),
      // Freshness probe for the jobs-summary path: a fixed source uploadedAt so a
      // rebuilt summary stamps + validates deterministically in tests.
      blobUploadedAt: (uploadedAtMock = vi.fn(async () => "T1")),
    },
  } as NodeJS.Module;

  auth = requireFromHere(authPath);
  handler = requireFromHere(jobsPath);
});

describe("GET /api/jobs field visibility", () => {
  it("returns active jobs but hides draft and archived jobs from field lists", async () => {
    const res = await call({ method: "GET", userId: "u_field", role: "electrician" });
    expect(res.statusCode).toBe(200);
    expect((res.body as { jobs: Array<{ id: string }> }).jobs.map((job) => job.id)).toEqual([
      "job-active",
    ]);
  });

  it("returns 404 for field reads of draft or archived jobs", async () => {
    for (const id of ["job-draft", "job-archived"]) {
      const res = await call({
        method: "GET",
        userId: "u_field",
        role: "electrician",
        query: { id },
      });
      expect(res.statusCode).toBe(404);
    }
  });

  it("a finished job stays in the crew's list for the callback window, then leaves it but stays openable (docs/job-lifecycle.md)", async () => {
    const store = (blob.get("jobs.json") as { jobs: Array<{ id: string; status: string; completedAt?: string }> }).jobs;
    const job = store.find((j) => j.id === "job-active")!;

    // Finished yesterday → "finishing": listed and openable.
    job.status = "complete";
    job.completedAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    let list = await call({ method: "GET", userId: "u_field", role: "electrician" });
    expect((list.body as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id)).toContain("job-active");
    let fieldGet = await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active" } });
    expect(fieldGet.statusCode).toBe(200);

    // Finished 45 days ago → "closed": out of the default list, still openable by id.
    job.completedAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    list = await call({ method: "GET", userId: "u_field", role: "electrician" });
    expect((list.body as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id)).not.toContain("job-active");
    fieldGet = await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active" } });
    expect(fieldGet.statusCode).toBe(200);

    // A complete job with NO stamp (status set before stamping existed) reads as closed.
    delete job.completedAt;
    list = await call({ method: "GET", userId: "u_field", role: "electrician" });
    expect((list.body as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id)).not.toContain("job-active");

    // Admin: still sees it (with the Complete status) so it stays on admin lists.
    const adminGet = await call({ method: "GET", userId: "u_admin", role: "admin", query: { id: "job-active" } });
    expect(adminGet.statusCode).toBe(200);
    expect((adminGet.body as { job: { status: string } }).job.status).toBe("complete");
    const adminList = await call({ method: "GET", userId: "u_admin", role: "admin" });
    expect((adminList.body as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id)).toContain("job-active");
  });
});

describe("GET /api/jobs?id=…&withStats=1 — single-job hub stats truthfulness", () => {
  it("omits stats* on a plain single-job GET (unchanged behaviour)", async () => {
    const res = await call({
      method: "GET",
      userId: "u_admin",
      role: "admin",
      query: { id: "job-active" },
    });
    expect(res.statusCode).toBe(200);
    const job = (res.body as { job: Record<string, unknown> }).job;
    expect(job.id).toBe("job-active");
    expect(job.statsCrewCount).toBeUndefined();
    expect(job.statsAreaCount).toBeUndefined();
    expect(job.statsItpsActive).toBeUndefined();
  });

  it("enriches the single-job GET with real stats* when ?withStats=1 (no fabricated 'all clear')", async () => {
    // Real per-job data so the counts are non-trivial (and would all read as
    // undefined under the pre-fix single-job path that returned before stats).
    blob.set("jobs/job-active/data.json", {
      dwellings: {},
      snags: [],
      evidence: [{ id: "e1", status: "submitted" }],
      snagsV2: [{ id: "s1", status: "open" }],
    });
    blob.set("jobs/job-active/itps.json", {
      instances: [{ id: "i1", status: "witnessed" }],
    });
    // Deliver-card counts (Job Builder redesign follow-up): material requests
    // in the ONE global blob (still-in-motion statuses count; delivered/
    // cancelled + other jobs' requests don't) and the per-job RFI register
    // (open|sent count; answered/closed don't).
    blob.set("material-requests.json", {
      requests: [
        { id: "m1", jobId: "job-active", status: "requested" },
        { id: "m2", jobId: "job-active", status: "ordered" },
        { id: "m3", jobId: "job-active", status: "delivered" },
        { id: "m4", jobId: "job-active", status: "cancelled" },
        { id: "m5", jobId: "job-other", status: "requested" },
      ],
    });
    blob.set("jobs/job-active/rfis.json", {
      rfis: [
        { id: "r1", status: "open" },
        { id: "r2", status: "sent" },
        { id: "r3", status: "answered" },
        { id: "r4", status: "closed" },
      ],
    });

    const res = await call({
      method: "GET",
      userId: "u_admin",
      role: "admin",
      query: { id: "job-active", withStats: "1" },
    });
    expect(res.statusCode).toBe(200);
    const job = (res.body as { job: Record<string, number> }).job;
    // stats* are now PRESENT on the single-job GET (they used to be undefined,
    // collapsing the hub Status/attention card into a fabricated "all clear").
    expect(job.statsCrewCount).toBe(2); // u_field + u_lh assigned to job-active
    expect(job.statsAreaCount).toBe(1); // the archived area is stripped from the projection
    expect(job.statsEvidenceV2Pending).toBe(1);
    expect(job.statsSnagsV2Active).toBe(1);
    expect(job.statsItpsActive).toBe(1);
    expect(job.statsItpsNeedsReview).toBe(1);
    expect(job.statsMaterialRequestsOpen).toBe(2); // requested + ordered; not delivered/cancelled/other-job
    expect(job.statsRfisOpen).toBe(2); // open + sent; not answered/closed
  });
});

describe("money-field redaction (#382)", () => {
  const MONEY = [
    "contractValue",
    "labourEstimate",
    "materialEstimate",
    "claimedToDate",
    "paidToDate",
    "oldestClaimDays",
  ] as const;

  it.each([
    ["electrician (field)", "u_field", "electrician"],
    ["leading hand", "u_lh", "lh"],
    ["client (own job)", "u_client", "client"],
  ])("%s sees NO money fields on single or list GET", async (_label, userId, role) => {
    const single = await call({ method: "GET", userId, role, query: { id: "job-active" } });
    expect(single.statusCode).toBe(200);
    const job = (single.body as { job: Record<string, unknown> }).job;
    for (const f of MONEY) expect(job, f).not.toHaveProperty(f);

    const listRes = await call({ method: "GET", userId, role });
    const rows = (listRes.body as { jobs: Record<string, unknown>[] }).jobs;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) for (const f of MONEY) expect(row, f).not.toHaveProperty(f);
  });

  it("withStats list rows are redacted the same way", async () => {
    const res = await call({
      method: "GET",
      userId: "u_field",
      role: "electrician",
      query: { withStats: "1" },
    });
    const rows = (res.body as { jobs: Record<string, unknown>[] }).jobs;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) for (const f of MONEY) expect(row, f).not.toHaveProperty(f);
  });

  it("admin TIER responses keep every figure untouched", async () => {
    for (const [userId, role] of [
      ["u_admin", "admin"],
      ["u_office", "office"],
    ] as const) {
      const single = await call({ method: "GET", userId, role, query: { id: "job-active" } });
      const job = (single.body as { job: Record<string, unknown> }).job;
      expect(job).toMatchObject({
        contractValue: 120000,
        labourEstimate: 40000,
        materialEstimate: 30000,
        claimedToDate: 50000,
        paidToDate: 45000,
        oldestClaimDays: 12,
      });
    }
  });
});

describe("client + contract fields (#228)", () => {
  const COMMERCIAL = ["clientReference", "contractNotes"] as const;

  it.each([
    ["electrician (field)", "u_field", "electrician"],
    ["leading hand", "u_lh", "lh"],
    ["client (own job)", "u_client", "client"],
  ])("%s sees NO client/contract fields on single, list or withStats", async (_label, userId, role) => {
    const single = await call({ method: "GET", userId, role, query: { id: "job-active" } });
    expect(single.statusCode).toBe(200);
    const job = (single.body as { job: Record<string, unknown> }).job;
    for (const f of COMMERCIAL) expect(job, f).not.toHaveProperty(f);

    const list = await call({ method: "GET", userId, role });
    for (const row of (list.body as { jobs: Record<string, unknown>[] }).jobs) {
      for (const f of COMMERCIAL) expect(row, f).not.toHaveProperty(f);
    }
    const stats = await call({ method: "GET", userId, role, query: { withStats: "1" } });
    for (const row of (stats.body as { jobs: Record<string, unknown>[] }).jobs) {
      for (const f of COMMERCIAL) expect(row, f).not.toHaveProperty(f);
    }
  });

  it("admin tier sees the client/contract values untouched", async () => {
    const single = await call({ method: "GET", userId: "u_admin", role: "admin", query: { id: "job-active" } });
    expect((single.body as { job: Record<string, unknown> }).job).toMatchObject({
      clientReference: "PO-7788",
      contractNotes: "Net 30. Excludes after-hours work.",
    });
  });

  it("a leading hand cannot WRITE client/contract fields (403, no change)", async () => {
    const put = await call({
      method: "PUT",
      userId: "u_lh",
      role: "lh",
      body: { id: "job-active", clientReference: "SNEAKY" },
    });
    expect(put.statusCode).toBe(403);
    const stored = (blob.get("jobs.json") as { jobs: Array<{ id: string; clientReference?: string }> })
      .jobs.find((j) => j.id === "job-active")!;
    expect(stored.clientReference).toBe("PO-7788"); // unchanged
  });

  it("admin PUT updates the fields; blank/null clears them", async () => {
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        clientReference: "  CON-99  ",
        contractValue: 250000,
        contractNotes: "Line one\nLine two",
      },
    });
    expect(put.statusCode).toBe(200);
    let stored = (blob.get("jobs.json") as {
      jobs: Array<{ id: string; clientReference?: string; contractValue?: number; contractNotes?: string }>;
    }).jobs.find((j) => j.id === "job-active")!;
    expect(stored.clientReference).toBe("CON-99"); // trimmed
    expect(stored.contractValue).toBe(250000);
    expect(stored.contractNotes).toBe("Line one\nLine two"); // newlines preserved

    const clear = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", clientReference: null, contractNotes: "" },
    });
    expect(clear.statusCode).toBe(200);
    stored = (blob.get("jobs.json") as {
      jobs: Array<{ id: string; clientReference?: string; contractNotes?: string }>;
    }).jobs.find((j) => j.id === "job-active")!;
    expect(stored).not.toHaveProperty("clientReference"); // cleared
    expect(stored).not.toHaveProperty("contractNotes"); // cleared
  });
});

describe("defect liability period fields (#235)", () => {
  function storedJob(id: string) {
    return (blob.get("jobs.json") as { jobs: Array<Record<string, unknown>> }).jobs.find(
      (j) => j.id === id,
    )!;
  }
  function auditActions(): string[] {
    const out: string[] = [];
    for (const [key, value] of blob.entries()) {
      if (!key.startsWith("audit/")) continue;
      for (const e of (value as { entries?: Array<{ action: string }> }).entries ?? []) {
        out.push(e.action);
      }
    }
    return out;
  }

  it("admin PUT sets handover + defect-period dates and fires job.handover_set", async () => {
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        handoverDate: "2026-06-01",
        defectPeriodEndsAt: "2026-08-30",
      },
    });
    expect(put.statusCode).toBe(200);
    const stored = storedJob("job-active");
    expect(stored.handoverDate).toBe("2026-06-01");
    expect(stored.defectPeriodEndsAt).toBe("2026-08-30");
    expect(auditActions()).toContain("job.handover_set");
  });

  it("clearing the handover date fires job.handover_cleared", async () => {
    await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", handoverDate: "2026-06-01", defectPeriodEndsAt: "2026-08-30" },
    });
    const clear = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", handoverDate: null },
    });
    expect(clear.statusCode).toBe(200);
    const stored = storedJob("job-active");
    expect(stored.handoverDate).toBe(""); // cleared
    expect(auditActions()).toContain("job.handover_cleared");
  });

  it("rejects defectPeriodEndsAt before handoverDate (400, no write)", async () => {
    writeBlobMock.mockClear();
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        handoverDate: "2026-08-30",
        defectPeriodEndsAt: "2026-06-01",
      },
    });
    expect(put.statusCode).toBe(400);
    expect((put.body as { error: string }).error).toMatch(/on or after handoverDate/);
    expect(writeBlobMock).not.toHaveBeenCalledWith("jobs.json", expect.anything());
  });

  it("audit fix: a partial PUT can't set defectPeriodEndsAt before the STORED handoverDate (400, no write)", async () => {
    // First store a handover date.
    await call({ method: "PUT", userId: "u_admin", role: "admin", body: { id: "job-active", handoverDate: "2026-08-30" } });
    writeBlobMock.mockClear();
    // A partial PUT touching ONLY defectPeriodEndsAt must validate the EFFECTIVE
    // (stored + patch) pair, not just the patch — the old guard only fired when
    // both dates arrived together, so this used to slip through.
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", defectPeriodEndsAt: "2026-06-01" },
    });
    expect(put.statusCode).toBe(400);
    expect((put.body as { error: string }).error).toMatch(/on or after handoverDate/);
    expect(writeBlobMock).not.toHaveBeenCalledWith("jobs.json", expect.anything());
  });

  it("rejects a malformed handoverDate (400)", async () => {
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", handoverDate: "2026/06/01" },
    });
    expect(put.statusCode).toBe(400);
    expect((put.body as { error: string }).error).toMatch(/handoverDate must be YYYY-MM-DD/);
  });

  it("a leading hand cannot WRITE the defect-period dates (403, no change)", async () => {
    const put = await call({
      method: "PUT",
      userId: "u_lh",
      role: "lh",
      body: { id: "job-active", handoverDate: "2026-06-01" },
    });
    expect(put.statusCode).toBe(403);
    expect(storedJob("job-active")).not.toHaveProperty("handoverDate"); // unchanged
  });
});

describe("scope-of-work visibility + writes (#200)", () => {
  it("field and client GETs never carry scopeOfWork (single, list, withStats)", async () => {
    for (const [userId, role] of [
      ["u_field", "electrician"],
      ["u_client", "client"],
    ] as const) {
      const single = await call({ method: "GET", userId, role, query: { id: "job-active" } });
      expect((single.body as { job: Record<string, unknown> }).job).not.toHaveProperty("scopeOfWork");
      const list = await call({ method: "GET", userId, role });
      for (const row of (list.body as { jobs: Record<string, unknown>[] }).jobs) {
        expect(row).not.toHaveProperty("scopeOfWork");
      }
      const stats = await call({ method: "GET", userId, role, query: { withStats: "1" } });
      for (const row of (stats.body as { jobs: Record<string, unknown>[] }).jobs) {
        expect(row).not.toHaveProperty("scopeOfWork");
      }
    }
  });

  it("a leading hand READS scope (audience adminAndLH) but cannot WRITE it", async () => {
    const single = await call({
      method: "GET",
      userId: "u_lh",
      role: "lh",
      query: { id: "job-active" },
    });
    const job = (single.body as { job: { scopeOfWork: unknown[] } }).job;
    expect(job.scopeOfWork).toHaveLength(1);
    // ...but the LH still never sees money fields.
    expect(job).not.toHaveProperty("contractValue");

    const put = await call({
      method: "PUT",
      userId: "u_lh",
      role: "lh",
      body: { id: "job-active", scopeOfWork: [{ title: "Sneaky edit" }] },
    });
    expect(put.statusCode).toBe(403);
  });

  it("admin PUT round-trips with server ids + normalised order; empty array clears", async () => {
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        scopeOfWork: [
          { title: "Second item", detail: "" },
          { id: "sw_1", title: "Supply and install DB-1", detail: "Incl. testing" },
        ],
      },
    });
    expect(put.statusCode).toBe(200);
    const stored = (blob.get("jobs.json") as { jobs: Array<{ id: string; scopeOfWork: Array<Record<string, unknown>> }> })
      .jobs.find((j) => j.id === "job-active")!.scopeOfWork;
    expect(stored).toHaveLength(2);
    expect(stored.map((i) => i.order)).toEqual([0, 1]); // normalised
    expect(stored[1]!.id).toBe("sw_1"); // existing id preserved
    expect(String(stored[0]!.id)).toMatch(/^sw_/); // server-assigned

    const clear = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", scopeOfWork: [] },
    });
    expect(clear.statusCode).toBe(200);
    const cleared = (blob.get("jobs.json") as { jobs: Array<{ id: string; scopeOfWork: unknown[] }> })
      .jobs.find((j) => j.id === "job-active")!.scopeOfWork;
    expect(cleared).toEqual([]);
  });

  it("PUT rejects a same-name remap that collapses into duplicate live area ids (no write)", async () => {
    // job-active already has a live area "Current area" (id area-current). Two
    // input areas BOTH named "Current area" carry distinct submitted ids, so
    // validateAreaGroups passes — but the name-based remap reuses area-current
    // for both, collapsing them onto one live id. The persisted-output guard
    // must reject this before writeBlob.
    const writesBefore = writeBlobMock.mock.calls.length;
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        areaGroups: [
          {
            id: "group-a",
            name: "Group A",
            areas: [
              { id: "ar_new1", name: "Current area" },
              { id: "ar_new2", name: "Current area" },
            ],
          },
        ],
      },
    });
    expect(put.statusCode).toBe(400);
    expect((put.body as { error: string }).error).toContain("duplicate");
    expect((put.body as { error: string }).error).toContain("area-current");
    // No jobs.json write happened for this rejected PUT.
    expect(writeBlobMock.mock.calls.length).toBe(writesBefore);
    // And the stored job still has exactly one live area-current.
    const stored = (blob.get("jobs.json") as {
      jobs: Array<{ id: string; areaGroups?: Array<{ areas?: Array<{ id: string; archived?: boolean }> }> }>;
    }).jobs.find((j) => j.id === "job-active");
    const liveCurrent = (stored?.areaGroups ?? [])
      .flatMap((g) => g.areas ?? [])
      .filter((a) => a.id === "area-current" && !a.archived);
    expect(liveCurrent).toHaveLength(1);
  });

  it("PUT accepts a valid areaGroups update that remaps without a collision", async () => {
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        areaGroups: [
          {
            id: "group-a",
            name: "Group A",
            areas: [
              { id: "area-current", name: "Current area" },
              { id: "ar_new", name: "New room" },
            ],
          },
        ],
      },
    });
    expect(put.statusCode).toBe(200);
    const stored = (blob.get("jobs.json") as {
      jobs: Array<{ id: string; areaGroups: Array<{ areas: Array<{ id: string; name: string }> }> }>;
    }).jobs.find((j) => j.id === "job-active")!;
    const ids = stored.areaGroups.flatMap((g) => g.areas).map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length); // unique
    expect(ids).toContain("area-current");
    expect(stored.areaGroups[0]!.areas.map((a) => a.name)).toContain("New room");
  });

  // #578 — the PUT remap must not lose server-owned structural metadata or
  // delete archived entries the payload can't carry. Server is the retention
  // authority (the client structureFrozen guard is not relied on).
  const areasOf = (gi = 0) =>
    (
      blob.get("jobs.json") as {
        jobs: Array<{
          id: string;
          areaGroups: Array<{
            areas: Array<{ id: string; name: string; archived?: boolean; order?: number; customFields?: unknown }>;
          }>;
        }>;
      }
    ).jobs.find((j) => j.id === "job-active")!.areaGroups[gi]!.areas;

  it("#578: retains an archived area the payload omits (not deleted)", async () => {
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        // omits area-archived entirely (what the builder/direct PUT does)
        areaGroups: [{ id: "group-a", name: "Group A", areas: [{ id: "area-current", name: "Current area" }] }],
      },
    });
    expect(put.statusCode).toBe(200);
    const archived = areasOf().find((a) => a.id === "area-archived");
    expect(archived).toBeTruthy();
    expect(archived!.archived).toBe(true);
    expect(archived!.name).toBe("Archived area");
  });

  it("#578: preserves order + customFields on a matched active area when the payload omits them", async () => {
    // seed metadata
    await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        areaGroups: [
          {
            id: "group-a",
            name: "Group A",
            areas: [
              { id: "area-current", name: "Current area", order: 5, customFields: [{ key: "floor", label: "Floor", value: "L3" }] },
              { id: "area-archived", name: "Archived area", archived: true },
            ],
          },
        ],
      },
    });
    // edit again WITHOUT order/customFields (a builder round-trip drops them)
    await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", areaGroups: [{ id: "group-a", name: "Group A", areas: [{ id: "area-current", name: "Current area" }] }] },
    });
    const cur = areasOf().find((a) => a.name === "Current area")!;
    expect(cur.order).toBe(5);
    expect(cur.customFields).toEqual([{ key: "floor", label: "Floor", value: "L3", type: "text" }]);
    expect(areasOf().some((a) => a.name === "Archived area" && a.archived)).toBe(true);
  });

  it("#578: still deletes an ACTIVE area the payload omits (only archived is retained)", async () => {
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        // omits BOTH area-current (active) and area-archived (archived)
        areaGroups: [{ id: "group-a", name: "Group A", areas: [{ id: "ar_new", name: "Brand new" }] }],
      },
    });
    expect(put.statusCode).toBe(200);
    const names = areasOf().map((a) => a.name);
    expect(names).not.toContain("Current area"); // active omitted → deleted (legit edit)
    expect(names).toContain("Archived area"); // archived omitted → retained
    expect(names).toContain("Brand new");
  });

  it("validation: missing title and oversized detail are hard 400s", async () => {
    const noTitle = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", scopeOfWork: [{ title: "" }] },
    });
    expect(noTitle.statusCode).toBe(400);
    const huge = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", scopeOfWork: [{ title: "ok", detail: "x".repeat(2001) }] },
    });
    expect(huge.statusCode).toBe(400);
    expect((huge.body as { error: string }).error).toContain("2000");
  });
});

// #377 — structure editing for jobs with archived rooms/tasks. The builder no
// longer freezes; it sends only LIVE structure and the server re-appends the
// archived items the payload omits (server is the retention authority). These
// round-trip tests assert archived JOB-LEVEL tasks survive byte-for-byte AND
// the #491 area-id uniqueness invariant still holds after the merge.
describe("PUT /api/jobs — archived job-level task retention (#377)", () => {
  // Seed an archived + a live job-level rough-in task and an archived fit-off
  // task directly onto the stored job, alongside the existing archived AREA.
  const seedArchivedJobTasks = () => {
    const data = blob.get("jobs.json") as {
      jobs: Array<{
        id: string;
        roughInTasks?: unknown[];
        fitOffTasks?: unknown[];
      }>;
    };
    const job = data.jobs.find((j) => j.id === "job-active")!;
    job.roughInTasks = [
      { id: "rt_live", name: "Pull cables" },
      { id: "rt_arch", name: "Old conduit run", archived: true, archivedAt: "2026-01-02", archivedBy: "u_admin" },
    ];
    job.fitOffTasks = [
      { id: "ft_arch", name: "Legacy GPO swap", archived: true },
    ];
    blob.set("jobs.json", data);
  };

  const jobTasks = () => {
    const job = (
      blob.get("jobs.json") as {
        jobs: Array<{
          id: string;
          roughInTasks?: Array<{ id: string; name: string; archived?: boolean; archivedAt?: string; archivedBy?: string }>;
          fitOffTasks?: Array<{ id: string; name: string; archived?: boolean }>;
          areaGroups?: Array<{ areas?: Array<{ id: string; name: string; archived?: boolean }> }>;
        }>;
      }
    ).jobs.find((j) => j.id === "job-active")!;
    return job;
  };

  it("retains an archived job-level rough-in task the structure PUT omits (byte-for-byte) and keeps the archived area; area ids stay unique", async () => {
    seedArchivedJobTasks();
    // A structure edit: rename the live rough-in task, add a new one, and carry
    // ONLY live tasks (what the builder sends). Also edit areaGroups, omitting
    // the archived area entirely — both archived task + archived area must survive.
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        areaGroups: [
          { id: "group-a", name: "Group A", areas: [{ id: "area-current", name: "Current area" }] },
        ],
        roughInTasks: [
          { id: "rt_live", name: "Pull cables and tray" }, // rename of the live task
          { name: "Terminate DB" }, // brand-new task (server mints id)
        ],
        fitOffTasks: [{ name: "Fit accessories" }],
      },
    });
    expect(put.statusCode).toBe(200);

    const job = jobTasks();

    // Archived rough-in task survives BYTE-FOR-BYTE (id, name, archived flags).
    const archRough = (job.roughInTasks ?? []).find((t) => t.id === "rt_arch");
    expect(archRough).toEqual({
      id: "rt_arch",
      name: "Old conduit run",
      archived: true,
      archivedAt: "2026-01-02",
      archivedBy: "u_admin",
    });
    // The live task renamed but kept its id (progress-preserving).
    const liveRough = (job.roughInTasks ?? []).find((t) => t.id === "rt_live");
    expect(liveRough).toEqual({ id: "rt_live", name: "Pull cables and tray" });
    // New task got persisted too.
    expect((job.roughInTasks ?? []).some((t) => t.name === "Terminate DB")).toBe(true);

    // Archived fit-off task survives even though the payload replaced fit-off.
    const archFit = (job.fitOffTasks ?? []).find((t) => t.id === "ft_arch");
    expect(archFit).toEqual({ id: "ft_arch", name: "Legacy GPO swap", archived: true });
    expect((job.fitOffTasks ?? []).some((t) => t.name === "Fit accessories")).toBe(true);

    // The archived AREA is still retained (existing #578 discipline, asserted here too).
    const archArea = (job.areaGroups ?? []).flatMap((g) => g.areas ?? []).find((a) => a.id === "area-archived");
    expect(archArea?.archived).toBe(true);

    // #491 invariant: live area ids stay unique after the merge.
    const liveAreaIds = (job.areaGroups ?? [])
      .flatMap((g) => g.areas ?? [])
      .filter((a) => !a.archived)
      .map((a) => a.id);
    expect(new Set(liveAreaIds).size).toBe(liveAreaIds.length);
  });

  it("a structure PUT never silently un-archives a job-level task even if the payload re-uses its name", async () => {
    seedArchivedJobTasks();
    // Payload carries a LIVE task with the same name as the archived one.
    // The archived task must survive (retention re-appends it) and the live
    // entry is a new live task — the archived one is NOT resurrected/edited.
    const put = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: {
        id: "job-active",
        roughInTasks: [{ name: "Pull cables" }], // only the live one survives as live
      },
    });
    expect(put.statusCode).toBe(200);
    const job = jobTasks();
    const archived = (job.roughInTasks ?? []).filter((t) => t.archived);
    expect(archived).toHaveLength(1);
    expect(archived[0]).toEqual({
      id: "rt_arch",
      name: "Old conduit run",
      archived: true,
      archivedAt: "2026-01-02",
      archivedBy: "u_admin",
    });
  });
});

describe("POST and PUT /api/jobs", () => {
  it("writes a job.created (source builder) audit entry on create (#581)", async () => {
    const created = await call({
      method: "POST",
      userId: "u_admin",
      role: "admin",
      body: { name: "SMOKE_TEST_audit_job", status: "draft" },
    });
    expect(created.statusCode).toBe(200);

    const auditRows: Array<Record<string, unknown>> = [];
    for (const [key, val] of blob.entries()) {
      if (key.startsWith("audit/") && val && Array.isArray((val as { entries?: unknown[] }).entries)) {
        auditRows.push(...(val as { entries: Array<Record<string, unknown>> }).entries);
      }
    }
    const createdRows = auditRows.filter((e) => e.action === "job.created");
    expect(createdRows).toHaveLength(1);
    expect(createdRows[0]).toMatchObject({
      action: "job.created",
      actorId: "u_admin",
      targetType: "job",
      targetId: "smoke-test-audit-job",
    });
    expect((createdRows[0]!.metadata as { source: string }).source).toBe("builder");
  });

  it("creates an office-only draft, updates it, publishes it, and parks it as draft", async () => {
    const created = await call({
      method: "POST",
      userId: "u_admin",
      role: "admin",
      body: { name: "SMOKE_TEST_api_job", status: "draft" },
    });
    expect(created.statusCode).toBe(200);
    expect((created.body as { job: { status: string } }).job.status).toBe("draft");

    const updated = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "smoke-test-api-job", siteAddress: "1 Test Rd" },
    });
    expect(updated.statusCode).toBe(200);
    expect((updated.body as { job: { siteAddress: string } }).job.siteAddress).toBe("1 Test Rd");

    for (const status of ["active", "draft"] as const) {
      const res = await call({
        method: "PUT",
        userId: "u_admin",
        role: "admin",
        body: { id: "smoke-test-api-job", status },
      });
      expect(res.statusCode).toBe(200);
      expect((res.body as { job: { status: string } }).job.status).toBe(status);
    }
  });

  it("stores the job's client on create, changes it on PUT, clears it with blank, and reads it back (owner pull 2026-10-03)", async () => {
    const created = await call({
      method: "POST",
      userId: "u_admin",
      role: "admin",
      body: { name: "SMOKE_TEST_client_job", status: "draft", clientName: "  Hutchinson Builders " },
    });
    expect(created.statusCode).toBe(200);
    expect((created.body as { job: { clientName: string } }).job.clientName).toBe("Hutchinson Builders");

    const changed = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "smoke-test-client-job", clientName: "Kane Constructions" },
    });
    expect(changed.statusCode).toBe(200);
    expect((changed.body as { job: { clientName: string } }).job.clientName).toBe("Kane Constructions");

    // Round-trips through the stored jobs.json the reads are built from.
    const stored = (blob.get("jobs.json") as { jobs: Array<{ id: string; clientName?: string }> }).jobs.find(
      (j) => j.id === "smoke-test-client-job"
    );
    expect(stored?.clientName).toBe("Kane Constructions");

    const cleared = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "smoke-test-client-job", clientName: "" },
    });
    expect(cleared.statusCode).toBe(200);
    expect((cleared.body as { job: { clientName: string } }).job.clientName).toBe("");

    const notText = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "smoke-test-client-job", clientName: 42 },
    });
    expect(notText.statusCode).toBe(400);
  });

  it("blocks field users from mutating builder data", async () => {
    const res = await call({
      method: "PUT",
      userId: "u_field",
      role: "electrician",
      body: { id: "job-active", name: "Not allowed" },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("PUT status validation (#383)", () => {
  it("rejects an out-of-enum status with 400 — 'paused' can never come back", async () => {
    const res = await call({
      method: "PUT",
      userId: "u_admin",
      role: "admin",
      body: { id: "job-active", status: "paused" },
    });
    expect(res.statusCode).toBe(400);
    expect(String((res.body as { error: string }).error)).toContain("status must be one of");
  });

  it("accepts every canonical status", async () => {
    for (const status of ["active", "complete", "archived", "on_hold", "draft"]) {
      const res = await call({
        method: "PUT",
        userId: "u_admin",
        role: "admin",
        body: { id: "job-active", status },
      });
      expect(res.statusCode, status).toBe(200);
    }
  });
});

describe("role normalisation — admin tier + LH aliases", () => {
  it("unassigned admin-tier (office) can open and list draft/archived jobs", async () => {
    // Regression for the literal `role === 'admin'` single-GET gate: the admin
    // TIER can edit a draft via PUT (canManageJob) and must be able to open it.
    for (const id of ["job-draft", "job-archived"]) {
      const res = await call({ method: "GET", userId: "u_office", role: "office", query: { id } });
      expect(res.statusCode).toBe(200);
      expect((res.body as { job: { id: string } }).job.id).toBe(id);
    }
    const list = await call({ method: "GET", userId: "u_office", role: "office" });
    expect(list.statusCode).toBe(200);
    expect((list.body as { jobs: Array<{ id: string }> }).jobs.map((job) => job.id)).toEqual([
      "job-active",
      "job-draft",
      "job-archived",
    ]);
  });

  it("field users still 404 on draft/archived single GET (no widening)", async () => {
    for (const id of ["job-draft", "job-archived"]) {
      const res = await call({ method: "GET", userId: "u_field", role: "electrician", query: { id } });
      expect(res.statusCode).toBe(404);
    }
  });

  it("an LH alias ('lh') is held to the money/module edit restriction", async () => {
    const res = await call({
      method: "PUT",
      userId: "u_lh",
      role: "lh",
      body: { id: "job-active", contractValue: 5 },
    });
    expect(res.statusCode).toBe(403);
  });

  it("an LH alias can still edit field-safe basics (e.g. site address)", async () => {
    const res = await call({
      method: "PUT",
      userId: "u_lh",
      role: "lh",
      body: { id: "job-active", siteAddress: "7 Cable St" },
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { job: { siteAddress: string } }).job.siteAddress).toBe("7 Cable St");
  });

  it("only office-tier callers can opt into archived structural data", async () => {
    const field = await call({
      method: "GET",
      userId: "u_field",
      role: "electrician",
      query: { id: "job-active", includeArchived: "1" },
    });
    expect(field.statusCode).toBe(200);
    expect(
      (field.body as { job: { areaGroups: Array<{ areas: Array<{ id: string }> }> } }).job
        .areaGroups[0]!.areas.map((area) => area.id)
    ).toEqual(["area-current"]);

    const office = await call({
      method: "GET",
      userId: "u_office",
      role: "office",
      query: { id: "job-active", includeArchived: "1" },
    });
    expect(office.statusCode).toBe(200);
    expect(
      (office.body as { job: { areaGroups: Array<{ areas: Array<{ id: string }> }> } }).job
        .areaGroups[0]!.areas.map((area) => area.id)
    ).toEqual(["area-current", "area-archived"]);
  });
});

describe("DELETE /api/jobs — QA test-job cleanup", () => {
  // Re-seed jobs.json with the test-data shapes this branch guards:
  // a parked smoke job (deletable), the allowed Active fixture (refused —
  // active), and a real draft (refused — not test data). Done per-test on
  // top of beforeEach so the shared fixture other suites assert against
  // stays untouched.
  function seedTestJobs() {
    blob.set("jobs.json", {
      jobs: [
        { id: "job-real-draft", name: "Real Client Fitout", status: "draft" },
        { id: "smoke-test-1-job-b", name: "SMOKE_TEST_1_Job_Builder", status: "draft" },
        { id: "smoke-test-2-job-b", name: "SMOKE_TEST_2_Job_Builder", status: "draft" },
        { id: "qa-seed-field-active-job", name: "QA_SEED_FIELD_ACTIVE_JOB", status: "active" },
      ],
    });
    blob.set("jobs/smoke-test-1-job-b/data.json", { dwellings: {}, snags: [], notes: [] });
    blob.set("jobs/smoke-test-1-job-b/audit.json", { entries: [] });
    blob.set("jobs/smoke-test-2-job-b/data.json", { dwellings: {}, snags: [], notes: [] });
  }

  function jobsIds(): string[] {
    return (blob.get("jobs.json") as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id);
  }

  it("is admin-only — field and office-tier callers get 403", async () => {
    seedTestJobs();
    for (const caller of [
      { userId: "u_field", role: "electrician" },
      { userId: "u_office", role: "office" },
      { userId: "u_lh", role: "lh" },
    ]) {
      const res = await call({
        method: "DELETE",
        ...caller,
        query: { id: "smoke-test-1-job-b" },
      });
      expect(res.statusCode).toBe(403);
    }
    expect(jobsIds()).toContain("smoke-test-1-job-b");
  });

  it("admits the owner — their cleanup card must not 403", async () => {
    seedTestJobs();
    const res = await call({
      method: "DELETE",
      userId: "u_owner",
      role: "owner",
      query: { id: "smoke-test-1-job-b" },
    });
    expect(res.statusCode).toBe(200);
    expect(jobsIds()).not.toContain("smoke-test-1-job-b");
  });

  it("404s on an unknown id and 400s without an id", async () => {
    seedTestJobs();
    const missing = await call({
      method: "DELETE",
      userId: "u_admin",
      role: "admin",
      query: { id: "nope" },
    });
    expect(missing.statusCode).toBe(404);
    const noId = await call({ method: "DELETE", userId: "u_admin", role: "admin" });
    expect(noId.statusCode).toBe(400);
  });

  it("refuses real jobs — only QA-prefixed names are deletable", async () => {
    seedTestJobs();
    const res = await call({
      method: "DELETE",
      userId: "u_admin",
      role: "admin",
      query: { id: "job-real-draft" },
    });
    expect(res.statusCode).toBe(400);
    expect((res.body as { error: string }).error).toMatch(/only automated test jobs/i);
    expect(jobsIds()).toContain("job-real-draft");
  });

  it("refuses active test jobs — protects the allowed Active fixture", async () => {
    seedTestJobs();
    const res = await call({
      method: "DELETE",
      userId: "u_admin",
      role: "admin",
      query: { id: "qa-seed-field-active-job" },
    });
    expect(res.statusCode).toBe(400);
    expect((res.body as { error: string }).error).toMatch(/park it to draft/i);
    expect(jobsIds()).toContain("qa-seed-field-active-job");
  });

  it("deletes a parked smoke job: row removed, per-job blobs swept, others intact", async () => {
    seedTestJobs();
    const res = await call({
      method: "DELETE",
      userId: "u_admin",
      role: "admin",
      query: { id: "smoke-test-1-job-b" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true, deletedId: "smoke-test-1-job-b" });
    expect(jobsIds()).toEqual([
      "job-real-draft",
      "smoke-test-2-job-b",
      "qa-seed-field-active-job",
    ]);
    expect(blob.has("jobs/smoke-test-1-job-b/data.json")).toBe(false);
    expect(blob.has("jobs/smoke-test-1-job-b/audit.json")).toBe(false);
  });

  it("batch-deletes several parked jobs with a SINGLE jobs.json write", async () => {
    seedTestJobs();
    const res = await call({
      method: "DELETE",
      userId: "u_admin",
      role: "admin",
      query: { id: "smoke-test-1-job-b,smoke-test-2-job-b" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      deleted: ["smoke-test-1-job-b", "smoke-test-2-job-b"],
      refused: [],
    });
    expect(jobsIds()).toEqual(["job-real-draft", "qa-seed-field-active-job"]);
    expect(blob.has("jobs/smoke-test-1-job-b/data.json")).toBe(false);
    expect(blob.has("jobs/smoke-test-2-job-b/data.json")).toBe(false);
    // The whole point of the batch form: one read-modify-write of
    // jobs.json per request, so a second delete can never operate on (and
    // resurrect from) a pre-write snapshot.
    const jobsWrites = writeBlobMock.mock.calls.filter(([key]) => key === "jobs.json");
    expect(jobsWrites).toHaveLength(1);
  });

  it("batch reports refused ids (real / live / unknown) without failing eligible ones", async () => {
    seedTestJobs();
    const res = await call({
      method: "DELETE",
      userId: "u_admin",
      role: "admin",
      query: {
        id: "smoke-test-1-job-b,job-real-draft,qa-seed-field-active-job,nope",
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as {
      ok: boolean;
      deleted: string[];
      refused: Array<{ id: string; error: string }>;
    };
    expect(body.deleted).toEqual(["smoke-test-1-job-b"]);
    expect(body.refused.map((r) => r.id)).toEqual([
      "job-real-draft",
      "qa-seed-field-active-job",
      "nope",
    ]);
    expect(body.refused[0]!.error).toMatch(/only automated test jobs/i);
    expect(body.refused[1]!.error).toMatch(/park it to draft/i);
    expect(body.refused[2]!.error).toMatch(/not found/i);
    // Refused rows are untouched.
    expect(jobsIds()).toEqual([
      "job-real-draft",
      "smoke-test-2-job-b",
      "qa-seed-field-active-job",
    ]);
  });

  // #355: destructive-delete tombstone. The per-job audit blob dies with the
  // job, so a durable `job.deleted` entry is written (blocking) to the
  // cross-surface monthly journal BEFORE `jobs/<id>/audit.json` is erased.
  function auditEntries(): Array<Record<string, unknown>> {
    const rows: Array<Record<string, unknown>> = [];
    for (const [key, val] of blob.entries()) {
      if (
        key.startsWith("audit/") &&
        val &&
        Array.isArray((val as { entries?: unknown[] }).entries)
      ) {
        rows.push(...(val as { entries: Array<Record<string, unknown>> }).entries);
      }
    }
    return rows;
  }

  it("#355: writes a durable job.deleted tombstone that SURVIVES the erase", async () => {
    seedTestJobs();
    const res = await call({
      method: "DELETE",
      userId: "u_admin",
      role: "admin",
      query: { id: "smoke-test-1-job-b" },
    });
    expect(res.statusCode).toBe(200);
    // Per-job trail is gone…
    expect(blob.has("jobs/smoke-test-1-job-b/audit.json")).toBe(false);
    // …but the cross-surface tombstone survives, capturing who/what.
    const tombstone = auditEntries().find(
      (e) => e.action === "job.deleted" && e.targetId === "smoke-test-1-job-b"
    );
    expect(tombstone).toBeDefined();
    expect(tombstone).toMatchObject({
      action: "job.deleted",
      actorId: "u_admin",
      targetType: "job",
      jobId: "smoke-test-1-job-b",
    });
    expect(String(tombstone?.summary)).toMatch(/SMOKE_TEST_1_Job_Builder/);
  });

  it("#355: the tombstone is written BEFORE audit.json is erased", async () => {
    seedTestJobs();
    // Order-probe: at the moment the per-job audit.json is erased, the durable
    // tombstone must already be present in the journal. jobs.js binds deleteBlob
    // at module load, so we install an instrumented deleteBlob on the cached
    // blob exports and re-require the handler so it captures the wrapped fn.
    let tombstonePresentAtErase: boolean | null = null;
    (requireFromHere.cache[blobPath]!.exports as { deleteBlob: unknown }).deleteBlob = vi.fn(
      async (key: string) => {
        if (key === "jobs/smoke-test-1-job-b/audit.json") {
          const rows = auditEntries();
          tombstonePresentAtErase = rows.some(
            (e) => e.action === "job.deleted" && e.targetId === "smoke-test-1-job-b"
          );
        }
        blob.delete(key);
      }
    );
    delete requireFromHere.cache[jobsPath];
    handler = requireFromHere(jobsPath);

    const res = await call({
      method: "DELETE",
      userId: "u_admin",
      role: "admin",
      query: { id: "smoke-test-1-job-b" },
    });
    expect(res.statusCode).toBe(200);
    // audit.json was erased AND the tombstone already existed when it was.
    expect(tombstonePresentAtErase).toBe(true);
  });

  it("#355: a failed tombstone write ABORTS the erase (503, audit.json intact)", async () => {
    seedTestJobs();
    // jobs.json write succeeds; the tombstone (audit/ key) write throws.
    writeBlobMock.mockImplementation(async (key: string, data: unknown) => {
      if (key.startsWith("audit/")) throw new Error("journal write boom");
      blob.set(key, clone(data));
    });
    const res = await call({
      method: "DELETE",
      userId: "u_admin",
      role: "admin",
      query: { id: "smoke-test-1-job-b" },
    });
    expect(res.statusCode).toBe(503);
    // Generic message — no storage internals leaked to the caller.
    expect((res.body as { error: string }).error).toMatch(/audit write failed/i);
    expect((res.body as { error: string }).error).not.toMatch(/boom|blob|journal write/i);
    // The per-job audit blob is STILL intact — the trail was never lost.
    expect(blob.has("jobs/smoke-test-1-job-b/audit.json")).toBe(true);
  });
});

describe("POST /api/jobs?action=duplicate (#190)", () => {
  beforeEach(() => {
    blob.set("jobs.json", {
      jobs: [
        {
          id: "townhouse-a",
          name: "Townhouse A",
          status: "active",
          type: null,
          siteAddress: "1 Estate Rd",
          siteContactName: "Bob the Super",
          inductionRequired: true,
          startDate: "2026-05-01",
          ref: "JOB-0042",
          clientUserId: "u_client_1",
          statsCrewCount: 7,
          roughInTasks: [
            { id: "rt_1", name: "Rough-in power", order: 1 },
            { id: "rt_2", name: "Old task", archived: true },
          ],
          fitOffTasks: [{ id: "ft_1", name: "Fit-off power" }],
          areaGroups: [
            {
              id: "ag_1",
              name: "Ground",
              areas: [
                {
                  id: "ar_1",
                  name: "Kitchen",
                  spaceType: "wet area",
                  roughInTasks: [{ id: "rt_9", name: "Island feed" }],
                },
                { id: "ar_2", name: "Old laundry", archived: true },
              ],
            },
            { id: "ag_2", name: "Demolished wing", archived: true, areas: [] },
          ],
        },
      ],
    });
  });

  it("admin duplicates: fresh ids, draft status, structure copied, archived + operational state dropped", async () => {
    const res = await call({
      method: "POST",
      userId: "u_admin",
      role: "admin",
      query: { action: "duplicate", id: "townhouse-a" },
    });
    expect(res.statusCode).toBe(200);
    const job = (res.body as { job: Record<string, unknown> }).job;
    expect(job.name).toBe("Townhouse A (copy)");
    expect(job.status).toBe("draft");

    const stored = (blob.get("jobs.json") as { jobs: Array<Record<string, unknown>> }).jobs.find(
      (j) => j.name === "Townhouse A (copy)"
    )!;
    expect(stored.id).not.toBe("townhouse-a");
    // structure copied, fresh ids
    const groups = stored.areaGroups as Array<Record<string, unknown>>;
    expect(groups).toHaveLength(1); // archived wing dropped
    expect(groups[0]!.name).toBe("Ground");
    expect(groups[0]!.id).not.toBe("ag_1");
    const areas = groups[0]!.areas as Array<Record<string, unknown>>;
    expect(areas).toHaveLength(1); // archived laundry dropped
    expect(areas[0]!.name).toBe("Kitchen");
    expect(areas[0]!.id).not.toBe("ar_1");
    expect(areas[0]!.spaceType).toBe("wet area");
    const overrides = areas[0]!.roughInTasks as Array<Record<string, unknown>>;
    expect(overrides[0]!.name).toBe("Island feed");
    expect(overrides[0]!.id).not.toBe("rt_9");
    const rt = stored.roughInTasks as Array<Record<string, unknown>>;
    expect(rt.map((t) => t.name)).toEqual(["Rough-in power"]); // archived task dropped
    expect(rt[0]!.id).not.toBe("rt_1");
    // site basics copied; operational state NOT
    expect(stored.siteAddress).toBe("1 Estate Rd");
    expect(stored.siteContactName).toBe("Bob the Super");
    expect(stored.inductionRequired).toBe(true);
    expect(stored.clientUserId).toBeNull();
    expect(stored.ref).toBeUndefined();
    expect(stored.startDate).toBeUndefined();
    expect(stored.statsCrewCount).toBeUndefined();
    // per-job blobs seeded EMPTY (no task state / evidence / history copied)
    expect(blob.get(`jobs/${stored.id}/data.json`)).toEqual({ dwellings: {}, snags: [], notes: [] });
    // audit records the source
    const audit = blob.get(`jobs/${stored.id}/audit.json`) as { entries: Array<{ kind: string; summary: string }> };
    expect(audit.entries[0]!.kind).toBe("duplicated");
    expect(audit.entries[0]!.summary).toContain("townhouse-a");
  });

  it("second copy gets a non-colliding name and id", async () => {
    await call({ method: "POST", userId: "u_admin", role: "admin", query: { action: "duplicate", id: "townhouse-a" } });
    const res2 = await call({ method: "POST", userId: "u_admin", role: "admin", query: { action: "duplicate", id: "townhouse-a" } });
    expect(res2.statusCode).toBe(200);
    expect((res2.body as { job: { name: string } }).job.name).toBe("Townhouse A (copy 2)");
  });

  it("the duplicate is invisible to the field until published", async () => {
    await call({ method: "POST", userId: "u_admin", role: "admin", query: { action: "duplicate", id: "townhouse-a" } });
    const res = await call({ method: "GET", userId: "u_field", role: "electrician" });
    const names = (res.body as { jobs: Array<{ name: string }> }).jobs.map((j) => j.name);
    expect(names).not.toContain("Townhouse A (copy)");
  });

  it("403s non-admin tiers and 404s an unknown source", async () => {
    const lh = await call({ method: "POST", userId: "u_lh", role: "lh", query: { action: "duplicate", id: "townhouse-a" } });
    expect(lh.statusCode).toBe(403);
    const missing = await call({ method: "POST", userId: "u_admin", role: "admin", query: { action: "duplicate", id: "nope" } });
    expect(missing.statusCode).toBe(404);
  });
});

// Guards the Phil-LCP read-path perf change: the GET prelude now fires the three
// INDEPENDENT cold blob reads (users.json via getCurrentUser, jobs.json, and —
// on the list GET — job-types.json) concurrently instead of serially, and the
// list enrichment consumes that PREFETCHED job-types data. These prove the
// parallelization is output-preserving and still auth-gated.
describe("GET /api/jobs read-path parallelization (perf) — output parity", () => {
  it("field list still resolves typeName from the (now prefetched, parallel) job-types.json", async () => {
    const jobsBlob = blob.get("jobs.json") as { jobs: Array<Record<string, unknown>> };
    jobsBlob.jobs.find((j) => j.id === "job-active")!.type = "jt_resi";
    blob.set("job-types.json", { jobTypes: [{ id: "jt_resi", name: "Residential" }] });

    const res = await call({ method: "GET", userId: "u_field", role: "electrician" });
    expect(res.statusCode).toBe(200);
    const jobs = (res.body as { jobs: Array<Record<string, unknown>> }).jobs;
    // Visibility is unchanged by the parallelization: active only, no draft/archived.
    expect(jobs.map((j) => j.id)).toEqual(["job-active"]);
    // typeName resolved from the prefetched lookup (proves jobTypesData is consumed).
    expect(jobs[0]!.typeName).toBe("Residential");
  });

  it("does not leak job data on an unauthenticated GET (parallel reads discarded before the 401 gate)", async () => {
    const res = createRes();
    await handler({ method: "GET", query: {}, headers: {} }, res);
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toHaveProperty("jobs");
  });
});

// Guards the Phil jobs-summary read path (FLAG_PHIL_JOBS_SUMMARY_READ): the
// field/LH plain LIST is served from the derived jobs-summary.json (rebuilt here
// from the in-memory jobs.json on first read). These prove parity with the full
// read on the fields field consumers use, per-role redaction, visibility, and
// that admin/unauth are never summary-served.
describe("GET /api/jobs jobs-summary read path (perf, flag-gated)", () => {
  type JobRow = Record<string, unknown>;
  const rows = (r: { body: unknown }) => (r.body as { jobs: JobRow[] }).jobs;
  const used = (r: { body: unknown }) =>
    rows(r).map((j) => ({
      id: j.id,
      name: j.name,
      status: j.status,
      ref: j.ref,
      siteAddress: j.siteAddress,
      typeName: j.typeName,
    }));

  beforeEach(() => {
    // Give the active job the fields the field list shows + a resolvable type.
    const jobsBlob = blob.get("jobs.json") as { jobs: JobRow[] };
    const active = jobsBlob.jobs.find((j) => j.id === "job-active")!;
    active.type = "jt_resi";
    active.ref = "JOB-001";
    active.siteAddress = "1 Smith St";
    active.scopeOfWork = [{ id: "sw_1", title: "Supply and install DB-1" }];
    blob.set("job-types.json", { jobTypes: [{ id: "jt_resi", name: "Residential" }] });
  });
  afterEach(() => {
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
    delete process.env.FLAG_SUPABASE_READ_PHIL_JOBS;
  });

  it("PRECEDENCE: summary path supersedes the supabase_read_phil_jobs PG overlay for the field list", async () => {
    // Both field-path overlays on. The summary must WIN (it removes the monolith
    // read; the PG overlay only rides on top of it). Proven by the response
    // omitting structure (areaGroups) — the summary record drops it, the full/
    // overlay read keeps it — so structure-absent == summary path ran.
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    process.env.FLAG_SUPABASE_READ_PHIL_JOBS = "1";
    const res = await call({ method: "GET", userId: "u_field", role: "electrician" });
    expect(res.statusCode).toBe(200);
    const active = rows(res).find((j) => j.id === "job-active")!;
    expect(active).toBeDefined();
    expect(active).not.toHaveProperty("areaGroups"); // summary path (not the overlay/full read)
    expect(active.typeName).toBe("Residential");
  });

  it("PARITY: summary path === full read on the used fields + visibility (field tier)", async () => {
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
    const full = await call({ method: "GET", userId: "u_field", role: "electrician" });
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const summary = await call({ method: "GET", userId: "u_field", role: "electrician" });

    expect(summary.statusCode).toBe(200);
    expect(used(summary)).toEqual(used(full));
    // visibility unchanged: only the assigned active job (no draft/archived)
    expect(rows(summary).map((j) => j.id)).toEqual(["job-active"]);
    // typeName resolved from the pre-built summary
    expect(rows(summary)[0]!.typeName).toBe("Residential");
    // money never present on the cheap path
    expect(rows(summary)[0]).not.toHaveProperty("contractValue");
  });

  it("ROLE REDACTION: LH sees scopeOfWork via the summary, a plain field worker does not", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const lh = await call({ method: "GET", userId: "u_lh", role: "lh" });
    const field = await call({ method: "GET", userId: "u_field", role: "electrician" });
    const lhActive = rows(lh).find((j) => j.id === "job-active")!;
    const fieldActive = rows(field).find((j) => j.id === "job-active")!;
    expect(lhActive.scopeOfWork).toBeDefined();
    expect(fieldActive.scopeOfWork).toBeUndefined();
  });

  it("SCOPE GUARD: admin list is NOT summary-served even with the flag on (keeps full structure)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const res = await call({ method: "GET", userId: "u_admin", role: "admin" });
    const active = rows(res).find((j) => j.id === "job-active")!;
    expect(active).toBeDefined();
    // the full read carries areaGroups; the summary omits it → proves the full path ran
    expect(active.areaGroups).toBeDefined();
  });

  it("WITHSTATS: ?withStats=1 uses the SUMMARY path (no areaGroups) with correct snag/ITP stats", async () => {
    // 2 active snags (open + in_progress; closed excluded), 2 active ITPs
    // (witnessed + pending; completed excluded; archived excluded).
    blob.set("jobs/job-active/data.json", {
      snagsV2: [{ status: "open" }, { status: "in_progress" }, { status: "closed" }],
    });
    blob.set("jobs/job-active/itps.json", {
      instances: [
        { status: "witnessed" },
        { status: "pending" },
        { status: "completed" },
        { status: "in-progress", archived: true },
      ],
    });
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const res = await call({
      method: "GET",
      userId: "u_field",
      role: "electrician",
      query: { withStats: "1" },
    });
    const active = rows(res).find((j) => j.id === "job-active")!;
    expect(active).not.toHaveProperty("areaGroups"); // summary path, not the full read
    expect(active.statsSnagsV2Active).toBe(2);
    expect(active.statsItpsActive).toBe(2);
    // task/area stats (need areaGroups) are NOT served on this path
    expect(active).not.toHaveProperty("statsTasksTotal");
    // and still no money on the cheap path
    expect(active).not.toHaveProperty("contractValue");
  });

  it("WITHSTATS PARITY: summary stats == full-read stats for the two field stats", async () => {
    blob.set("jobs/job-active/data.json", {
      snagsV2: [{ status: "open" }, { status: "rejected" }, { status: "verified" }],
    });
    blob.set("jobs/job-active/itps.json", { instances: [{ status: "witnessed" }] });
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
    const full = await call({ method: "GET", userId: "u_field", role: "electrician", query: { withStats: "1" } });
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const summary = await call({ method: "GET", userId: "u_field", role: "electrician", query: { withStats: "1" } });
    const f = rows(full).find((j) => j.id === "job-active")!;
    const s = rows(summary).find((j) => j.id === "job-active")!;
    expect({ snags: s.statsSnagsV2Active, itps: s.statsItpsActive }).toEqual({
      snags: f.statsSnagsV2Active,
      itps: f.statsItpsActive,
    });
    expect(s.statsSnagsV2Active).toBe(2); // open + rejected (verified excluded)
    expect(s.statsItpsActive).toBe(1);
  });

  it("WITHSTATS FALLBACK: a summary read failure falls back to the full read (no 500, areaGroups present)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    uploadedAtMock.mockRejectedValueOnce(new Error("blob list down")); // makes readJobsSummary throw
    const res = await call({ method: "GET", userId: "u_field", role: "electrician", query: { withStats: "1" } });
    expect(res.statusCode).toBe(200);
    const active = rows(res).find((j) => j.id === "job-active")!;
    expect(active).toBeDefined();
    expect(active).toHaveProperty("areaGroups"); // full read ran (fallback)
    expect(active).toHaveProperty("statsSnagsV2Active");
  });

  it("401: summary path leaks no job data when unauthenticated (flag on)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const res = createRes();
    await handler({ method: "GET", query: {}, headers: {} }, res);
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toHaveProperty("jobs");
  });
});

// Guards the Phil SINGLE-JOB structure projection (same FLAG_PHIL_JOBS_SUMMARY_READ):
// /api/jobs?id=… for field/LH is served from the per-job jobs/<id>/field-detail.json
// projection instead of the jobs.json monolith. These prove byte parity with the
// full single-job read, that the projection (not the monolith) is served on a fresh
// hit, never-stale rebuild, per-role redaction, money omission, admin scope-guard,
// draft/archived 404, fallback on error, and 401.
describe("GET /api/jobs?id=… job-detail projection (perf, flag-gated)", () => {
  const single = (r: { body: unknown }) => (r.body as { job: Record<string, unknown> }).job;
  const DETAIL_KEY = "jobs/job-active/field-detail.json";

  afterEach(() => {
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
    delete process.env.FLAG_SUPABASE_READ_PHIL_JOBS;
  });

  it("PARITY (field): projection === full read for the single-job GET (structure, archived-filter, redaction)", async () => {
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
    const full = single(await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active" } }));
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const proj = single(await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active" } }));
    expect(proj).toEqual(full);
    // structure kept + archived area filtered (projectJobStructure ran)
    const areas = (proj.areaGroups as Array<{ areas: Array<{ id: string }> }>)[0]!.areas.map((a) => a.id);
    expect(areas).toEqual(["area-current"]); // area-archived filtered out
    // money never present on the field path
    expect(proj).not.toHaveProperty("contractValue");
  });

  it("PARITY (LH): projection === full read, scopeOfWork retained for the leading hand", async () => {
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
    const full = single(await call({ method: "GET", userId: "u_lh", role: "lh", query: { id: "job-active" } }));
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const proj = single(await call({ method: "GET", userId: "u_lh", role: "lh", query: { id: "job-active" } }));
    expect(proj).toEqual(full);
    expect(proj.scopeOfWork).toBeDefined();
    expect(proj).not.toHaveProperty("contractValue"); // LH still never sees money
  });

  it("PROJECTION SERVED (fresh hit): a fresh per-job blob is served, not the monolith", async () => {
    blob.set(DETAIL_KEY, {
      builtFromUploadedAt: "T1", // matches the fixed uploadedAt mock → fresh
      record: { id: "job-active", name: "FROM-PROJECTION", status: "active", areaGroups: [] },
    });
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const job = single(await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active" } }));
    expect(job.name).toBe("FROM-PROJECTION"); // proves the projection blob (not jobs.json) was the source
  });

  it("PRECEDENCE: the projection supersedes the supabase_read_phil_jobs PG overlay for the field single-job read", async () => {
    blob.set(DETAIL_KEY, {
      builtFromUploadedAt: "T1",
      record: { id: "job-active", name: "FROM-PROJECTION", status: "active", areaGroups: [] },
    });
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    process.env.FLAG_SUPABASE_READ_PHIL_JOBS = "1"; // overlay on — projection must still win
    const job = single(await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active" } }));
    expect(job.name).toBe("FROM-PROJECTION"); // short-circuits before the monolith read + PG overlay
  });

  it("NEVER STALE (rebuild): a stale per-job blob is ignored; fresh monolith data is served + re-stamped", async () => {
    blob.set(DETAIL_KEY, {
      builtFromUploadedAt: "OLD", // mismatch vs "T1" → stale
      record: { id: "job-active", name: "STALE-NAME", status: "active", areaGroups: [] },
    });
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const job = single(await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active" } }));
    expect(job.name).toBe("Active"); // rebuilt from the monolith, not the stale blob
    // re-stamped with the current uploadedAt for the next read
    expect((blob.get(DETAIL_KEY) as { builtFromUploadedAt: string }).builtFromUploadedAt).toBe("T1");
  });

  it("ROLE REDACTION: a plain field worker's single-job projection carries no scopeOfWork", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const job = single(await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active" } }));
    expect(job.scopeOfWork).toBeUndefined();
  });

  it("SCOPE GUARD: admin single-job is NOT projection-served (keeps money via the full read)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const job = single(await call({ method: "GET", userId: "u_admin", role: "admin", query: { id: "job-active" } }));
    expect(job.contractValue).toBe(120000); // full read for admin → money intact ⇒ projection did not run
  });

  it("all-jobs access: a worker now reaches any ACTIVE job they're not assigned to", async () => {
    const jobsBlob = blob.get("jobs.json") as { jobs: Array<Record<string, unknown>> };
    jobsBlob.jobs.push({ id: "job-unassigned", name: "Someone else's site", status: "active" });
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const res = await call({ method: "GET", userId: "u_lh", role: "lh", query: { id: "job-unassigned" } });
    expect(res.statusCode).toBe(200); // assignment no longer scopes — active job is served
    expect(res.body).toHaveProperty("job");
  });

  it("DRAFT/ARCHIVED: field 404s through the projection path (falls through to the authoritative read)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    for (const id of ["job-draft", "job-archived"]) {
      const res = await call({ method: "GET", userId: "u_field", role: "electrician", query: { id } });
      expect(res.statusCode, id).toBe(404);
    }
  });

  it("WITHSTATS: ?id=…&withStats=1 stays on the full read (admin-hub knob, not projection-served)", async () => {
    blob.set("jobs/job-active/data.json", { snagsV2: [{ status: "open" }] });
    blob.set("jobs/job-active/itps.json", { instances: [{ status: "witnessed" }] });
    blob.set(DETAIL_KEY, {
      builtFromUploadedAt: "T1",
      record: { id: "job-active", name: "FROM-PROJECTION", status: "active", areaGroups: [] },
    });
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const job = single(await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active", withStats: "1" } }));
    expect(job.name).toBe("Active"); // full read ran (the projection marker did NOT win)
    expect(job).toHaveProperty("statsSnagsV2Active");
  });

  it("FALLBACK: a projection read error falls back to the full monolith read (no 500)", async () => {
    blob.set(DETAIL_KEY, {
      builtFromUploadedAt: "T1",
      record: { id: "job-active", name: "FROM-PROJECTION", status: "active", areaGroups: [] },
    });
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    uploadedAtMock.mockRejectedValueOnce(new Error("blob list down")); // makes readJobDetailProjection throw
    const res = await call({ method: "GET", userId: "u_field", role: "electrician", query: { id: "job-active" } });
    expect(res.statusCode).toBe(200);
    expect(single({ body: res.body }).name).toBe("Active"); // monolith served, not the seeded projection
  });

  it("401: projection path leaks no job when unauthenticated (flag on)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const res = createRes();
    await handler({ method: "GET", query: { id: "job-active" }, headers: {} }, res);
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toHaveProperty("job");
  });
});

// Admin Command-Centre fast stats: ?withStats=1&statsOnly=1 serves the per-job
// COUNT stats (crew/evidence/snags/itps-needs-review) from the jobs-summary base +
// the same per-job enrichment, SKIPPING the jobs.json monolith. The areaGroups-
// derived task stats are stripped (no structure on summary records → never a
// fabricated 0). Counts are parity-identical to the full withStats read.
describe("GET /api/jobs?withStats=1&statsOnly=1 — admin Command Centre fast stats", () => {
  const rows = (r: { body: unknown }) => (r.body as { jobs: Record<string, unknown>[] }).jobs;
  beforeEach(() => {
    blob.set("jobs/job-active/data.json", {
      snagsV2: [{ status: "open" }, { status: "closed" }], // 1 active
      evidence: [{ status: "submitted" }, { status: "approved" }], // 1 pending
    });
    blob.set("jobs/job-active/itps.json", {
      instances: [{ status: "witnessed" }, { status: "completed" }], // 1 needs-review
    });
  });
  afterEach(() => {
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
  });

  it("PARITY: statsOnly counts == full withStats for the Command-Centre stats (admin)", async () => {
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
    const full = rows(await call({ method: "GET", userId: "u_admin", role: "admin", query: { withStats: "1" } }))
      .find((j) => j.id === "job-active")!;
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const lite = rows(await call({ method: "GET", userId: "u_admin", role: "admin", query: { withStats: "1", statsOnly: "1" } }))
      .find((j) => j.id === "job-active")!;
    const pick = (j: Record<string, unknown>) => ({
      crew: j.statsCrewCount,
      evidence: j.statsEvidenceV2Pending,
      snags: j.statsSnagsV2Active,
      itpsReview: j.statsItpsNeedsReview,
    });
    expect(pick(lite)).toEqual(pick(full)); // same per-job counts, no monolith
    expect(lite.statsSnagsV2Active).toBe(1);
    expect(lite.statsEvidenceV2Pending).toBe(1);
    expect(lite.statsItpsNeedsReview).toBe(1);
  });

  it("STRIPS the areaGroups-derived task stats (never a fabricated task count)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const lite = rows(await call({ method: "GET", userId: "u_admin", role: "admin", query: { withStats: "1", statsOnly: "1" } }))
      .find((j) => j.id === "job-active")!;
    for (const k of ["statsTasksTotal", "statsTasksComplete", "statsPct", "statsAreaCount", "areaGroups"]) {
      expect(lite).not.toHaveProperty(k);
    }
  });

  it("ADMIN-tier path: an admin statsOnly list returns the count stats (200, no 500)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const res = await call({ method: "GET", userId: "u_admin", role: "admin", query: { withStats: "1", statsOnly: "1" } });
    expect(res.statusCode).toBe(200);
    const active = rows(res).find((j) => j.id === "job-active");
    expect(active).toBeDefined();
    expect(active).toHaveProperty("statsItpsNeedsReview");
  });

  it("401: statsOnly leaks nothing when unauthenticated", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const res = createRes();
    await handler({ method: "GET", query: { withStats: "1", statsOnly: "1" }, headers: {} }, res);
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toHaveProperty("jobs");
  });
});

// Admin opt-in base list: ?summary=1 (no withStats) serves the small jobs-summary
// base for admin surfaces needing only base fields (the /employees active-jobs
// picker). Opt-in — admin plain /api/jobs (no ?summary) keeps the full read + money.
describe("GET /api/jobs?summary=1 — admin base list from the summary", () => {
  const rows = (r: { body: unknown }) => (r.body as { jobs: Record<string, unknown>[] }).jobs;
  afterEach(() => {
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
  });

  it("serves base fields (id/name/status/ref) for admin, with NO money or structure", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const res = await call({ method: "GET", userId: "u_admin", role: "admin", query: { summary: "1" } });
    expect(res.statusCode).toBe(200);
    const active = rows(res).find((j) => j.id === "job-active")!;
    expect(active).toBeDefined();
    expect(active.name).toBe("Active");
    expect(active.status).toBe("active");
    // base read — never the heavy structure or money
    for (const k of ["areaGroups", "contractValue", "labourEstimate", "statsTasksTotal"]) {
      expect(active).not.toHaveProperty(k);
    }
  });

  it("ADMIN sees all statuses via ?summary=1 (parity with the admin plain list)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const ids = rows(await call({ method: "GET", userId: "u_admin", role: "admin", query: { summary: "1" } })).map((j) => j.id);
    expect(ids).toContain("job-active");
    expect(ids).toContain("job-draft"); // admin sees draft/archived (not filtered)
    expect(ids).toContain("job-archived");
  });

  it("NON-admin ?summary=1 does not get the admin base path (field served by its own summary block)", async () => {
    process.env.FLAG_PHIL_JOBS_SUMMARY_READ = "true";
    const res = await call({ method: "GET", userId: "u_field", role: "electrician", query: { summary: "1" } });
    // field is served by the field-summary block above → only its assigned active job
    expect(res.statusCode).toBe(200);
    expect(rows(res).map((j) => j.id)).toEqual(["job-active"]);
  });

  it("flag OFF: ?summary=1 falls through to the full read (admin still gets jobs)", async () => {
    delete process.env.FLAG_PHIL_JOBS_SUMMARY_READ;
    const res = await call({ method: "GET", userId: "u_admin", role: "admin", query: { summary: "1" } });
    expect(res.statusCode).toBe(200);
    const active = rows(res).find((j) => j.id === "job-active")!;
    expect(active).toHaveProperty("areaGroups"); // full read ran (flag off)
  });
});

describe("job lifecycle (docs/job-lifecycle.md)", () => {
  function storedJob(id: string) {
    return (blob.get("jobs.json") as { jobs: Array<Record<string, unknown>> }).jobs.find(
      (j) => j.id === id,
    )!;
  }
  function journal(): Array<{ action: string; targetId: string; metadata?: Record<string, unknown> }> {
    const out: Array<{ action: string; targetId: string; metadata?: Record<string, unknown> }> = [];
    for (const [key, value] of blob.entries()) {
      if (!key.startsWith("audit/")) continue;
      for (const e of (value as { entries?: Array<{ action: string; targetId: string; metadata?: Record<string, unknown> }> }).entries ?? []) {
        out.push(e);
      }
    }
    return out;
  }
  const DAY = 24 * 60 * 60 * 1000;

  it("marking a job finished stamps completedAt + who, and journals job.closed", async () => {
    const before = Date.now();
    const res = await call({ method: "PUT", userId: "u_admin", role: "admin", body: { id: "job-active", status: "complete" } });
    expect(res.statusCode).toBe(200);
    const job = storedJob("job-active");
    expect(job.status).toBe("complete");
    expect(typeof job.completedAt).toBe("string");
    expect(Date.parse(job.completedAt as string)).toBeGreaterThanOrEqual(before);
    expect(job.completedByUserId).toBe("u_admin");
    const closed = journal().find((e) => e.action === "job.closed");
    expect(closed?.targetId).toBe("job-active");
    expect(closed?.metadata).toMatchObject({ fromStatus: "active", toStatus: "complete" });
  });

  it("reopening stamps reopenedAt, keeps completedAt (history), journals job.reopened", async () => {
    await call({ method: "PUT", userId: "u_admin", role: "admin", body: { id: "job-active", status: "complete" } });
    const finishedAt = storedJob("job-active").completedAt;
    const res = await call({ method: "PUT", userId: "u_admin", role: "admin", body: { id: "job-active", status: "active" } });
    expect(res.statusCode).toBe(200);
    const job = storedJob("job-active");
    expect(job.status).toBe("active");
    expect(job.completedAt).toBe(finishedAt);
    expect(typeof job.reopenedAt).toBe("string");
    expect(journal().map((e) => e.action)).toEqual(expect.arrayContaining(["job.closed", "job.reopened"]));
  });

  it("finishing again moves the window forward — the crew's 30 days restart", async () => {
    const store = storedJob("job-active");
    store.status = "complete";
    store.completedAt = new Date(Date.now() - 45 * DAY).toISOString();
    await call({ method: "PUT", userId: "u_admin", role: "admin", body: { id: "job-active", status: "active" } });
    await call({ method: "PUT", userId: "u_admin", role: "admin", body: { id: "job-active", status: "complete" } });
    expect(Date.now() - Date.parse(storedJob("job-active").completedAt as string)).toBeLessThan(60_000);
  });

  it("a status-less PUT never touches the stamps; a leading hand still can't change status", async () => {
    await call({ method: "PUT", userId: "u_admin", role: "admin", body: { id: "job-active", status: "complete" } });
    const stamp = storedJob("job-active").completedAt;
    await call({ method: "PUT", userId: "u_admin", role: "admin", body: { id: "job-active", siteAddress: "1 New St" } });
    expect(storedJob("job-active").completedAt).toBe(stamp);
    const lh = await call({ method: "PUT", userId: "u_lh", role: "leadingHand", body: { id: "job-active", status: "active" } });
    expect(lh.statusCode).toBe(403);
    expect(storedJob("job-active").status).toBe("complete");
  });

  it("?scope=history finds closed jobs by name / IV code / street for the crew — capped, draft/archived never", async () => {
    const store = (blob.get("jobs.json") as { jobs: Array<Record<string, unknown>> }).jobs;
    const active = store.find((j) => j.id === "job-active")!;
    active.status = "complete";
    active.completedAt = new Date(Date.now() - 90 * DAY).toISOString();
    active.code = "IV7001";
    active.siteAddress = "100 Arthur St, Ryde";

    const byName = await call({ method: "GET", userId: "u_field", role: "electrician", query: { scope: "history", q: "acti" } });
    expect(byName.statusCode).toBe(200);
    const hits = (byName.body as { jobs: Array<{ id: string; phase?: string }> }).jobs;
    expect(hits.map((j) => j.id)).toEqual(["job-active"]);
    expect(hits[0]!.phase).toBe("closed");

    const byCode = await call({ method: "GET", userId: "u_field", role: "electrician", query: { scope: "history", q: "iv7001" } });
    expect((byCode.body as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id)).toEqual(["job-active"]);
    const byStreet = await call({ method: "GET", userId: "u_field", role: "electrician", query: { scope: "history", q: "arthur" } });
    expect((byStreet.body as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id)).toEqual(["job-active"]);

    // Draft / archived are office-only even by search; a 1-char query is nothing.
    const draft = await call({ method: "GET", userId: "u_field", role: "electrician", query: { scope: "history", q: "draft" } });
    expect((draft.body as { jobs: unknown[] }).jobs).toEqual([]);
    const archived = await call({ method: "GET", userId: "u_field", role: "electrician", query: { scope: "history", q: "archiv" } });
    expect((archived.body as { jobs: unknown[] }).jobs).toEqual([]);
    const short = await call({ method: "GET", userId: "u_field", role: "electrician", query: { scope: "history", q: "a" } });
    expect((short.body as { jobs: unknown[] }).jobs).toEqual([]);
  });

  it("history search caps its answer — a company's whole ledger never ships to a phone", async () => {
    const store = (blob.get("jobs.json") as { jobs: Array<Record<string, unknown>> }).jobs;
    for (let i = 0; i < 60; i++) {
      store.push({ id: `old-${i}`, name: `Old Job ${i}`, status: "complete", completedAt: new Date(Date.now() - 100 * DAY).toISOString() });
    }
    const res = await call({ method: "GET", userId: "u_field", role: "electrician", query: { scope: "history", q: "old job" } });
    expect((res.body as { jobs: unknown[] }).jobs.length).toBe(25);
    // …and none of them leak into the default list.
    const list = await call({ method: "GET", userId: "u_field", role: "electrician" });
    expect((list.body as { jobs: Array<{ id: string }> }).jobs.some((j) => j.id.startsWith("old-"))).toBe(false);
  });
});
