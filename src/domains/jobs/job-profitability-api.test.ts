import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #327 — GET /api/job-profitability. Admin-tier only; approved hours costed at
 * the EFFECTIVE-DATED cost rate (#304), non-approved excluded, unrated workers
 * named (never a silent 0), materials labelled a proxy. Walks the per-user
 * time-entry blobs via the @vercel/blob list + global fetch mock (same harness
 * the asset/tags walks use).
 */
const requireFromHere = createRequire(import.meta.url);
const blobPath = requireFromHere.resolve("../../../api/_lib/blob.js");
const authPath = requireFromHere.resolve("../../../api/_lib/auth.js");
const vercelBlobPath = requireFromHere.resolve("@vercel/blob");
const costRatesPath = requireFromHere.resolve("../../../api/_lib/cost-rates.js");
const profitPath = requireFromHere.resolve("../../../api/_lib/job-profitability.js");
const walkPath = requireFromHere.resolve("../../../api/_lib/time-entry-blobs.js");
const ledgerPath = requireFromHere.resolve("../../../api/_lib/job-materials.js");
const flagsPath = requireFromHere.resolve("../../../api/_lib/feature-flags.js");
const handlerPath = requireFromHere.resolve("../../../api/job-profitability.js");
const dbPath = requireFromHere.resolve("../../../api/_lib/supabase-db.js");
const invoiceStorePath = requireFromHere.resolve("../../../api/_lib/invoices/store.js");
const customerStorePath = requireFromHere.resolve("../../../api/_lib/customer-invoices/store.js");
const customerSummaryPath = requireFromHere.resolve("../../../api/_lib/customer-invoices/summary.js");

/** What the (mocked) supplier-invoice store answers for job-a; a thrown error
 *  simulates an unreachable Postgres. */
let invoiceSummary: { confirmedCents: number; confirmedCount: number; awaitingCount: number } | Error;
/** What the (mocked) store's materials breakdown answers for the printable report. */
let breakdown: Record<string, unknown>;
/** The job's customer stage invoices as the (mocked) store answers them; an
 *  Error simulates unreadable records, null a store with no tenant yet. */
let customerRows: Array<Record<string, unknown>> | Error | null;
let customerVariations: Array<Record<string, unknown>>;
let customerReads: number;

type Res = ReturnType<typeof createRes>;
let blob: Map<string, unknown>;
let auth: { signSession: (p: Record<string, unknown>) => string };
let handler: (req: Record<string, unknown>, res: Res) => Promise<unknown>;

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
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
    headers: {} as Record<string, string>,
    ended: null as unknown,
    setHeader(k: string, v: string) {
      this.headers[k.toLowerCase()] = v;
      return this;
    },
    end(payload?: unknown) {
      this.ended = payload ?? null;
      return this;
    },
  };
}

function cookieFor(userId: string, role: string): string {
  return `buhl_session=${auth.signSession({ userId, role, exp: Date.now() + 60_000 })}`;
}

async function call(opts: {
  role: string;
  userId?: string;
  query?: Record<string, string>;
}): Promise<Res> {
  const res = createRes();
  await handler(
    {
      method: "GET",
      query: opts.query || {},
      headers: { cookie: cookieFor(opts.userId || "u_admin", opts.role) },
      body: undefined,
    },
    res
  );
  return res;
}

beforeEach(() => {
  // The shared hours reader keeps a listing and proven file contents between
  // calls (api/_lib/time-entry-blobs.js); each test starts it empty.
  (requireFromHere("../../../api/_lib/time-entry-blobs.js") as { __resetForTests?: () => void }).__resetForTests?.();
  process.env.SESSION_SECRET = "test-session-secret-long-enough";
  blob = new Map<string, unknown>();
  blob.set("jobs.json", {
    jobs: [
      { id: "job-a", name: "Job A", status: "active", contractValue: 120000 },
      { id: "job-novalue", name: "No Value", status: "active" },
    ],
  });
  blob.set("users.json", {
    users: [
      { id: "u_admin", username: "boss", role: "admin" },
      { id: "u_field", username: "Sparky", role: "electrician" },
      { id: "u_field2", username: "Mate", role: "tradie" },
      { id: "u_lh", username: "Lead", role: "leadingHand" },
    ],
  });
  // u_field has a $52.50 rate from 2026-01-01; u_field2 has NONE (→ unrated).
  blob.set("workforce/cost-rates.json", {
    rates: {
      u_field: [
        { id: "cr1", costRateCents: 5250, chargeOutRateCents: null, effectiveFrom: "2026-01-01" },
      ],
    },
  });
  // Approved hours on job-a: u_field 8h (rated), u_field2 4h (unrated). A
  // SUBMITTED entry must be excluded. An entry on another job must be excluded.
  blob.set("users/u_field/time-entries/2026-06-01.json", {
    userId: "u_field",
    date: "2026-06-01",
    status: "approved",
    allocations: [{ jobId: "job-a", hours: 8 }],
  });
  blob.set("users/u_field/time-entries/2026-06-03.json", {
    userId: "u_field",
    date: "2026-06-03",
    status: "submitted",
    allocations: [{ jobId: "job-a", hours: 8 }],
  });
  blob.set("users/u_field2/time-entries/2026-06-02.json", {
    userId: "u_field2",
    date: "2026-06-02",
    status: "approved",
    allocations: [{ jobId: "job-a", hours: 4 }],
  });
  blob.set("users/u_field/time-entries/2026-06-04.json", {
    userId: "u_field",
    date: "2026-06-04",
    status: "approved",
    allocations: [{ jobId: "other-job", hours: 8 }],
  });
  blob.set("jobs/job-a/materials-list.json", { costRollup: { receivedExGst: 30000 } });

  for (const p of [
    authPath,
    handlerPath,
    costRatesPath,
    profitPath,
    walkPath,
    ledgerPath,
    flagsPath,
    customerSummaryPath,
  ])
    delete requireFromHere.cache[p];
  requireFromHere.cache[blobPath] = {
    id: blobPath,
    filename: blobPath,
    loaded: true,
    exports: {
      readBlob: vi.fn(async (key: string, fallback: unknown) =>
        blob.has(key) ? clone(blob.get(key)) : fallback
      ),
      writeBlob: vi.fn(async (key: string, data: unknown) => {
        blob.set(key, clone(data));
      }),
      setNoCache: vi.fn(),
    },
  } as NodeJS.Module;
  invoiceSummary = { confirmedCents: 0, confirmedCount: 0, awaitingCount: 0 };
  breakdown = { lines: [], invoices: [], invoicesWithoutLines: [], confirmedCents: 0, invoiceCount: 0 };
  requireFromHere.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { getDb: () => ({}) } } as NodeJS.Module;
  requireFromHere.cache[invoiceStorePath] = {
    id: invoiceStorePath,
    filename: invoiceStorePath,
    loaded: true,
    exports: {
      resolveTenant: async () => ({ id: "tenant", slug: "buhl" }),
      jobSummary: async (_sql: unknown, _t: string, jobId: string) => {
        if (invoiceSummary instanceof Error) throw invoiceSummary;
        return { jobId, ...invoiceSummary };
      },
      jobMaterialsBreakdown: async () => breakdown,
    },
  } as NodeJS.Module;
  customerRows = [];
  customerVariations = [];
  customerReads = 0;
  requireFromHere.cache[customerStorePath] = {
    id: customerStorePath,
    filename: customerStorePath,
    loaded: true,
    exports: {
      resolveTenant: async () => {
        customerReads++;
        return customerRows === null ? null : { id: "tenant", slug: "buhl" };
      },
      getProfile: async () => ({ jobId: "job-a", retentionBp: 0 }),
      listJobInvoices: async () => {
        if (customerRows instanceof Error) throw customerRows;
        return customerRows;
      },
      listVariations: async () => customerVariations,
    },
  } as NodeJS.Module;
  requireFromHere.cache[vercelBlobPath] = {
    id: vercelBlobPath,
    filename: vercelBlobPath,
    loaded: true,
    exports: {
      list: vi.fn(async ({ prefix }: { prefix: string }) => ({
        blobs: [...blob.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((k) => ({ pathname: k, url: `memory://${k}` })),
      })),
      put: vi.fn(async () => ({})),
    },
  } as NodeJS.Module;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const key = String(url)
        .replace(/^memory:\/\//, "")
        .replace(/\?.*$/, "");
      if (!blob.has(key)) return { ok: false, json: async () => null, text: async () => "" };
      return { ok: true, json: async () => clone(blob.get(key)), text: async () => JSON.stringify(blob.get(key)) };
    })
  );

  auth = requireFromHere(authPath);
  handler = requireFromHere(handlerPath);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.FLAG_JOB_MATERIALS_SPEND;
  delete process.env.FLAG_INVOICE_CAPTURE;
  delete process.env.FLAG_CUSTOMER_INVOICES;
});

describe("GET /api/job-profitability — confidentiality + shape (#327)", () => {
  it("403s a leading hand and a field worker", async () => {
    expect(
      (await call({ role: "leadingHand", userId: "u_lh", query: { jobId: "job-a" } })).statusCode
    ).toBe(403);
    expect(
      (await call({ role: "electrician", userId: "u_field", query: { jobId: "job-a" } })).statusCode
    ).toBe(403);
  });

  it("404s an unknown job and 400s a missing jobId", async () => {
    expect((await call({ role: "admin", query: { jobId: "nope" } })).statusCode).toBe(404);
    expect((await call({ role: "admin", query: {} })).statusCode).toBe(400);
  });
});

describe("GET /api/job-profitability — honest margin (#327)", () => {
  it("costs approved hours at the effective rate, names unrated workers, labels materials proxy", async () => {
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect(res.statusCode).toBe(200);
    const b = res.body as {
      contractValueCents: number;
      labourCostCents: number;
      materialCostCents: number;
      marginCents: number;
      completeness: { labour: string; material: string; unratedWorkers: string[] };
      hoursTotal: number;
      badges: string[];
    };
    // u_field 8h × 5250 = 42000c; u_field2 4h excluded (no rate); submitted + other-job excluded.
    expect(b.labourCostCents).toBe(42000);
    expect(b.completeness.labour).toBe("understated");
    expect(b.completeness.unratedWorkers).toEqual(["Mate"]);
    expect(b.completeness.material).toBe("received_proxy");
    expect(b.materialCostCents).toBe(3_000_000); // $30,000
    expect(b.contractValueCents).toBe(12_000_000); // $120,000
    expect(b.marginCents).toBe(12_000_000 - 42000 - 3_000_000);
    expect(b.hoursTotal).toBe(12); // 8 approved + 4 approved on job-a; submitted/other excluded
    expect(b.badges).toContain("1 worker unrated");
    expect(b.badges).toContain("materials proxy");
  });

  it("returns a null margin (never faked) for a job with no contract value", async () => {
    const res = await call({ role: "admin", query: { jobId: "job-novalue" } });
    expect(res.statusCode).toBe(200);
    const b = res.body as { marginCents: number | null; badges: string[] };
    expect(b.marginCents).toBeNull();
    expect(b.badges).toContain("no contract value set");
  });

  it("returns budget-variance lines (#341): actual vs estimate, null when no estimate", async () => {
    // Give job-a a labour estimate; leave the material estimate unset.
    (blob.get("jobs.json") as { jobs: Array<{ id: string; labourEstimate?: number }> }).jobs.find(
      (j) => j.id === "job-a"
    )!.labourEstimate = 500; // $500 = 50,000c
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect(res.statusCode).toBe(200);
    const b = res.body as {
      budget: { labourEstimateCents: number | null; materialEstimateCents: number | null };
      variance: {
        labour: { actualCents: number; budgetCents: number | null; varianceCents: number | null };
        material: { budgetCents: number | null };
        total: { actualCents: number; budgetCents: number | null };
      };
    };
    expect(b.budget.labourEstimateCents).toBe(50000);
    expect(b.budget.materialEstimateCents).toBeNull();
    expect(b.variance.labour).toMatchObject({
      actualCents: 42000,
      budgetCents: 50000,
      varianceCents: -8000,
    });
    expect(b.variance.material.budgetCents).toBeNull(); // no material estimate → null, not a fake 0
    expect(b.variance.total.actualCents).toBe(42000 + 3_000_000);
    expect(b.variance.total.budgetCents).toBe(12_000_000); // vs contractValue
  });
});

describe("GET /api/job-profitability — owner pull 2026-08-23 (rates links, charge-out, spend ledger)", () => {
  it("links each unrated worker to their employee record and uses the LIVE full name", async () => {
    (blob.get("users.json") as { users: Array<{ id: string; name?: string }> }).users.find(
      (u) => u.id === "u_field2"
    )!.name = "Mate Jones";
    blob.set("employees.json", {
      employees: [{ id: "emp_2", userId: "u_field2", firstName: "Mate", lastName: "Jones" }],
    });
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    const b = res.body as {
      completeness: { unratedWorkers: string[] };
      unratedWorkerRefs: Array<{ userId: string; name: string; employeeId: string | null }>;
    };
    expect(b.completeness.unratedWorkers).toEqual(["Mate Jones"]);
    expect(b.unratedWorkerRefs).toEqual([
      { userId: "u_field2", name: "Mate Jones", employeeId: "emp_2" },
    ]);
  });

  it("values approved hours at the charge-out rate where one exists, stating the coverage", async () => {
    blob.set("workforce/cost-rates.json", {
      rates: {
        u_field: [
          { id: "cr1", costRateCents: 5250, chargeOutRateCents: 9500, effectiveFrom: "2026-01-01" },
        ],
      },
    });
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    const b = res.body as {
      labourChargeOutCents: number | null;
      chargeOutHours: number;
      hoursTotal: number;
    };
    expect(b.labourChargeOutCents).toBe(8 * 9500); // only u_field carries a charge-out rate
    expect(b.chargeOutHours).toBe(8);
    expect(b.hoursTotal).toBe(12);
  });

  it("charge-out is null (never a fake 0) when no worker on the job has a charge-out rate", async () => {
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect((res.body as { labourChargeOutCents: number | null }).labourChargeOutCents).toBeNull();
  });

  it("with the job_materials_spend flag ON, materials come from the spend ledger and the legacy proxy is ignored", async () => {
    process.env.FLAG_JOB_MATERIALS_SPEND = "true";
    blob.set("jobs/job-a/materials-ledger.json", {
      lines: [
        {
          id: "ml_1",
          date: "2026-06-01",
          supplier: "L&H",
          description: null,
          amountCents: 18450,
          createdBy: "u_admin",
          createdByName: "boss",
          createdAt: "2026-06-01T00:00:00.000Z",
        },
        {
          id: "ml_2",
          date: "2026-06-02",
          supplier: "MM",
          description: "GPOs",
          amountCents: 5000,
          createdBy: "u_admin",
          createdByName: "boss",
          createdAt: "2026-06-02T00:00:00.000Z",
        },
        {
          id: "ml_3",
          date: "2026-06-03",
          supplier: "Gone",
          description: null,
          amountCents: 99999,
          createdBy: "u_admin",
          createdByName: "boss",
          createdAt: "2026-06-03T00:00:00.000Z",
          deletedAt: "2026-06-04T00:00:00.000Z",
        },
      ],
    });
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    const b = res.body as {
      materialCostCents: number;
      completeness: { material: string };
      badges: string[];
      marginCents: number;
    };
    expect(b.completeness.material).toBe("ledger");
    expect(b.materialCostCents).toBe(23450); // tombstoned line excluded; $30,000 proxy ignored
    expect(b.badges).toContain("materials from spend ledger");
    expect(b.marginCents).toBe(12_000_000 - 42000 - 23450);
  });

  it("with the flag ON but an empty ledger, falls back to the legacy proxy rather than claiming $0", async () => {
    process.env.FLAG_JOB_MATERIALS_SPEND = "true";
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect((res.body as { completeness: { material: string } }).completeness.material).toBe(
      "received_proxy"
    );
  });

  it("with the flag OFF the ledger is never read — materials stay on the legacy proxy", async () => {
    blob.set("jobs/job-a/materials-ledger.json", {
      lines: [
        {
          id: "ml_1",
          date: "2026-06-01",
          supplier: "L&H",
          description: null,
          amountCents: 18450,
          createdBy: "u_admin",
          createdByName: "boss",
          createdAt: "2026-06-01T00:00:00.000Z",
        },
      ],
    });
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    const b = res.body as { materialCostCents: number; completeness: { material: string } };
    expect(b.completeness.material).toBe("received_proxy");
    expect(b.materialCostCents).toBe(3_000_000);
  });

  it("walks EVERY page of the users/ listing (#935) — an entry on page two still counts", async () => {
    // Re-mock list with a two-page cursor protocol: page 1 carries nothing
    // useful, page 2 carries the approved entries.
    const keys = [...blob.keys()].filter((k) => k.startsWith("users/"));
    const [first, ...rest] = keys;
    const listMock = requireFromHere(vercelBlobPath) as { list: ReturnType<typeof vi.fn> };
    listMock.list.mockImplementation(async ({ cursor }: { cursor?: string }) => {
      if (!cursor)
        return {
          blobs: [{ pathname: first, url: `memory://${first}` }],
          hasMore: true,
          cursor: "page-2",
        };
      return { blobs: rest.map((k) => ({ pathname: k, url: `memory://${k}` })), hasMore: false };
    });
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect(res.statusCode).toBe(200);
    expect((res.body as { hoursTotal: number }).hoursTotal).toBe(12); // all approved job-a hours across both pages
  });
});

describe("GET /api/job-profitability — confirmed supplier invoices reach Materials (owner direction 2026-09-23)", () => {
  type Body = {
    materialCostCents: number;
    marginCents: number | null;
    completeness: { material: string };
    badges: string[];
    supplierInvoices: { confirmedCents: number; confirmedCount: number; awaitingCount: number; unavailable: boolean } | null;
  };
  it("with invoice_capture OFF the store is never consulted and the response carries no trace", async () => {
    invoiceSummary = new Error("must not be read");
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect(res.statusCode).toBe(200);
    const b = res.body as Body;
    expect(b.supplierInvoices).toBeNull();
    expect(b.completeness.material).toBe("received_proxy"); // legacy proxy, unchanged
  });
  it("invoices alone carry the Materials figure (source 'invoices'), the awaiting count is named, margin includes them", async () => {
    process.env.FLAG_INVOICE_CAPTURE = "true";
    invoiceSummary = { confirmedCents: 108_000, confirmedCount: 2, awaitingCount: 1 };
    const b = (await call({ role: "admin", query: { jobId: "job-a" } })).body as Body;
    expect(b.completeness.material).toBe("invoices");
    expect(b.materialCostCents).toBe(108_000);
    expect(b.supplierInvoices).toEqual({ confirmedCents: 108_000, confirmedCount: 2, awaitingCount: 1, unavailable: false });
    expect(b.badges).toContain("materials from supplier invoices");
    expect(b.marginCents).toBe(12_000_000 - 8 * 5250 - 108_000);
  });
  it("ledger lines + invoices add up under source 'ledger'", async () => {
    process.env.FLAG_INVOICE_CAPTURE = "true";
    process.env.FLAG_JOB_MATERIALS_SPEND = "true";
    blob.set("jobs/job-a/materials-ledger.json", {
      lines: [{ id: "l1", date: "2026-08-01", supplier: "L&H", description: null, amountCents: 18_450, addedBy: "boss", addedAt: "2026-08-01T00:00:00Z", removedAt: null }],
    });
    invoiceSummary = { confirmedCents: 50_000, confirmedCount: 1, awaitingCount: 0 };
    const b = (await call({ role: "admin", query: { jobId: "job-a" } })).body as Body;
    expect(b.completeness.material).toBe("ledger");
    expect(b.materialCostCents).toBe(18_450 + 50_000);
  });
  it("no confirmed invoices and no ledger → still the legacy proxy, never a fake 0 from the invoice store", async () => {
    process.env.FLAG_INVOICE_CAPTURE = "true";
    invoiceSummary = { confirmedCents: 0, confirmedCount: 0, awaitingCount: 3 };
    const b = (await call({ role: "admin", query: { jobId: "job-a" } })).body as Body;
    expect(b.completeness.material).toBe("received_proxy");
    expect(b.supplierInvoices?.awaitingCount).toBe(3);
  });
  it("an unreachable invoice store is REPORTED (unavailable), the rest of the figures still return", async () => {
    process.env.FLAG_INVOICE_CAPTURE = "true";
    invoiceSummary = Object.assign(new Error("pg down"), { code: "db" });
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect(res.statusCode).toBe(200);
    const b = res.body as Body;
    expect(b.supplierInvoices).toEqual({ confirmedCents: 0, confirmedCount: 0, awaitingCount: 0, unavailable: true });
    expect(b.completeness.material).toBe("received_proxy");
  });
});

describe("GET /api/job-profitability?format=pdf — the printable job cost report (2026-09-28)", () => {
  const pdfText = async (res: Res) => {
    const { extractPdfText } = requireFromHere("../../../api/_lib/invoices/pdf-text.js");
    return (await extractPdfText(res.ended as Buffer)).text as string;
  };
  it("is a PDF attachment for admins, with the same labour the JSON reports, every approved day, and named gaps", async () => {
    const json = (await call({ role: "admin", query: { jobId: "job-a" } })).body as { labourCostCents: number; hoursTotal: number };
    const res = await call({ role: "admin", query: { jobId: "job-a", format: "pdf" } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toMatch(/^attachment; filename="buhlos-job-report-job-a-\d{4}-\d{2}-\d{2}\.pdf"$/);
    expect(Buffer.isBuffer(res.ended)).toBe(true);
    const text = await pdfText(res);
    expect(text).toContain("Job cost report");
    expect(text).toContain("Job A");
    expect(text).toContain("$120,000.00"); // contract (jobs.json holds dollars)
    expect(text).toContain("$420.00"); // 8h x $52.50 — the JSON's labour cost
    expect(json.labourCostCents).toBe(42000);
    expect(text).toContain("12h approved");
    expect(text).toContain("8h more have been submitted but not approved"); // the submitted day is named, not counted
    expect(text).toContain("no cost rate is set for Mate");
    expect(text).toContain("Mon 01/06/2026");
    expect(text).toContain("Tue 02/06/2026");
    expect(text).not.toContain("Thu 04/06/2026"); // the other job's day
    expect(text).toContain("the older received-materials rollup"); // both material flags off: the legacy proxy is named, not passed off as detail
  });
  it("with invoices + the ledger on: categories with quantities, each invoice with its lines and buyer, receipts, typed dockets, the total", async () => {
    process.env.FLAG_INVOICE_CAPTURE = "true";
    process.env.FLAG_JOB_MATERIALS_SPEND = "true";
    invoiceSummary = { confirmedCents: 35000, confirmedCount: 2, awaitingCount: 1 };
    breakdown = {
      lines: [
        { id: "l1", invoiceId: "i1", lineNo: 1, description: "2.5MM TPS 100M ROLL", quantity: 3, unit: "roll", unitPriceCents: 8950, lineTotalCents: 26850, category: "cable", signedCents: 26850 },
        { id: "l2", invoiceId: "i1", lineNo: 2, description: "CABLE TIES PK100", quantity: 1, unit: "pk", unitPriceCents: 650, lineTotalCents: 650, category: "fixings", signedCents: 650 },
      ],
      invoices: [
        { invoiceId: "i1", supplierName: "Lawrence & Hanson", supplierInvoiceNumber: "LH-1", invoiceDate: "2026-06-01T00:00:00.000Z", documentType: "tax_invoice", source: "email", purchaser: "Dylan Sinclair", amountCents: 27500, lineCount: 2 },
        { invoiceId: "i2", supplierName: "Bunnings Warehouse", supplierInvoiceNumber: "4471", invoiceDate: "2026-06-02", documentType: "tax_invoice", source: "receipt", purchaser: "Sparky", amountCents: 7500, lineCount: 0 },
      ],
      invoicesWithoutLines: [], confirmedCents: 35000, invoiceCount: 2,
    };
    blob.set("jobs/job-a/materials-ledger.json", { lines: [{ id: "d1", date: "2026-06-03", supplier: "Cash sale - Middy", description: "Glands", amountCents: 4550, addedBy: "boss", addedAt: "2026-06-03T00:00:00Z" }] });
    const text = await pdfText(await call({ role: "admin", query: { jobId: "job-a", format: "pdf" } }));
    expect(text).toContain("By category");
    expect(text).toContain("Cable");
    expect(text).toContain("300 m"); // 3 rolls x 100M
    expect(text).toContain("LH-1");
    expect(text).toMatch(/Mon 01\/06\/2026\s+Lawrence & Hanson/); // a stored timestamp prints as a date, not "2026-06-01T00:00…"
    expect(text).not.toContain("T00:00:00");
    expect(text).toContain("picked up by Dylan Sinclair");
    expect(text).toContain("2.5MM TPS 100M ROLL");
    expect(text).toContain("receipt");
    expect(text).toContain("lines not itemised");
    expect(text).toContain("Cash sale - Middy");
    expect(text).toContain("1 supplier invoice is awaiting review and not included");
    expect(text).toContain("$395.50"); // materials total = ledger 45.50 + invoices 350.00
  });
  it("is refused to non-admins like the JSON", async () => {
    expect((await call({ role: "leadingHand", userId: "u_lh", query: { jobId: "job-a", format: "pdf" } })).statusCode).toBe(403);
  });
});

describe("GET /api/job-profitability — money in from customer stage invoices (#1151)", () => {
  type MoneyIn = {
    unavailable: boolean; sentCount: number; plannedCount: number; draftedCents: number; invoicedCents: number;
    paidCents: number | null; paidIncGstCents: number; dueIncGstCents: number; stillToInvoiceCents: number | null;
    overdueCount: number; cashCents: number | null; asOf: string | null; invoices?: unknown;
  };
  type Body = { customerInvoices: MoneyIn | null; labourCostCents: number; materialCostCents: number; marginCents: number | null };
  const inv = (over: Record<string, unknown>) => ({
    id: String(over.invoiceNumber), jobId: "job-a", kind: "stage", title: "Stage", basis: "amount", amountCents: 0, percentBp: null, extraLines: [],
    retentionBp: null, state: "sent", xeroInvoiceId: `x-${over.invoiceNumber}`, invoiceDate: "2026-06-01", dueDate: "2026-07-01",
    grossCents: over.xeroSubtotalCents, retentionCents: 0, netCents: over.xeroSubtotalCents,
    xeroTaxCents: Number(over.xeroSubtotalCents) / 10, xeroTotalCents: (Number(over.xeroSubtotalCents) * 11) / 10,
    xeroAmountPaidCents: 0, xeroAmountDueCents: 0, xeroAmountCreditedCents: 0, xeroDueDate: "2026-07-01", xeroFullyPaidOn: null,
    lastCheckedAt: "2026-07-02T00:00:00.000Z", drift: null, replacedById: null,
    ...over,
  });
  const three = () => [
    inv({ invoiceNumber: "IV1-1", title: "Deposit", xeroStatus: "PAID", xeroSubtotalCents: 10_000_00, xeroAmountPaidCents: 11_000_00, xeroFullyPaidOn: "2026-06-20", lastCheckedAt: "2026-07-01T00:00:00.000Z" }),
    inv({ invoiceNumber: "IV1-2", title: "Rough-in", xeroStatus: "AUTHORISED", xeroSubtotalCents: 20_000_00, xeroAmountDueCents: 22_000_00 }), // due 2026-07-01 → overdue today
    inv({ invoiceNumber: "IV1-3", title: "Fit-off", xeroStatus: "DRAFT", xeroSubtotalCents: 5_000_00 }),
    { id: "p1", jobId: "job-a", kind: "stage", title: "Final", basis: "amount", amountCents: 1_000_00, percentBp: null, extraLines: [], retentionBp: null, state: "planned" },
  ];

  it("with customer_invoices OFF the records are never read and the response carries no trace", async () => {
    customerRows = new Error("must not be read");
    const res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect(res.statusCode).toBe(200);
    expect((res.body as Body).customerInvoices).toBeNull();
    expect(customerReads).toBe(0);
  });

  it("reports invoiced, paid and owing from Xero's figures, and cash so far = paid (ex GST) − labour − materials", async () => {
    process.env.FLAG_CUSTOMER_INVOICES = "true";
    customerRows = three();
    const b = (await call({ role: "admin", query: { jobId: "job-a" } })).body as Body;
    const m = b.customerInvoices!;
    expect(m).toMatchObject({
      unavailable: false, sentCount: 3, plannedCount: 1,
      draftedCents: 5_000_00, invoicedCents: 30_000_00, paidCents: 10_000_00, paidIncGstCents: 11_000_00, dueIncGstCents: 22_000_00,
      overdueCount: 1, asOf: "2026-07-01T00:00:00.000Z",
    });
    expect(m.cashCents).toBe(10_000_00 - b.labourCostCents - b.materialCostCents);
    expect(m.invoices).toBeUndefined(); // the list is for the PDF only
    // the contract margin is untouched by money in
    expect(b.marginCents).toBe(120_000_00 - b.labourCostCents - b.materialCostCents);
  });

  it("nothing sent yet is a real zero, with the planned stages counted", async () => {
    process.env.FLAG_CUSTOMER_INVOICES = "true";
    customerRows = [three()[3]!];
    const m = ((await call({ role: "admin", query: { jobId: "job-a" } })).body as Body).customerInvoices!;
    expect(m).toMatchObject({ unavailable: false, sentCount: 0, plannedCount: 1, invoicedCents: 0, paidIncGstCents: 0, asOf: null });
  });

  it("part 2: what has gone to Xero less the job's costs, and approved variations in what the job is worth", async () => {
    process.env.FLAG_CUSTOMER_INVOICES = "true";
    customerRows = three();
    customerVariations = [{ status: "approved", approvedCents: 5_000_00 }, { status: "proposed", quotedCents: 9_000_00 }, { status: "declined", quotedCents: 1 }];
    const b = (await call({ role: "admin", query: { jobId: "job-a" } })).body as Body;
    const m = b.customerInvoices as MoneyIn & { billedCents: number; billedMarginCents: number | null; variationsApprovedCents: number; revisedContractCents: number | null };
    // approved in Xero + still a draft, ex GST
    expect(m.billedCents).toBe(35_000_00);
    expect(m.billedMarginCents).toBe(35_000_00 - b.labourCostCents - b.materialCostCents);
    // only the approved variation counts
    expect(m.variationsApprovedCents).toBe(5_000_00);
    expect(m.revisedContractCents).toBe(125_000_00);
    expect(m.stillToInvoiceCents).toBe(125_000_00 - 35_000_00);
    // the contract margin itself is left alone
    expect(b.marginCents).toBe(120_000_00 - b.labourCostCents - b.materialCostCents);
  });

  it("part 2: there is no 'margin on what was sent' until something has been", async () => {
    process.env.FLAG_CUSTOMER_INVOICES = "true";
    customerRows = [three()[3]!];
    const m = ((await call({ role: "admin", query: { jobId: "job-a" } })).body as Body).customerInvoices as MoneyIn & { billedCents: number; billedMarginCents: number | null };
    expect(m).toMatchObject({ billedCents: 0, billedMarginCents: null });
  });

  it("unreadable records are REPORTED (unavailable), never a quiet zero — and the rest of the card still answers", async () => {
    process.env.FLAG_CUSTOMER_INVOICES = "true";
    customerRows = Object.assign(new Error("pg down"), { code: "db" });
    let res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect(res.statusCode).toBe(200);
    expect((res.body as Body).customerInvoices).toEqual({ unavailable: true });
    expect((res.body as Body).labourCostCents).toBe(42000);
    customerRows = null; // the records aren't set up at all
    res = await call({ role: "admin", query: { jobId: "job-a" } });
    expect((res.body as Body).customerInvoices).toEqual({ unavailable: true });
  });

  it("the printable report gains an Invoicing section — only while the feature is on", async () => {
    const { extractPdfText } = requireFromHere("../../../api/_lib/invoices/pdf-text.js");
    const pdf = async () => (await extractPdfText((await call({ role: "admin", query: { jobId: "job-a", format: "pdf" } })).ended as Buffer)).text as string;
    customerRows = three();
    expect(await pdf()).not.toContain("Invoicing");
    process.env.FLAG_CUSTOMER_INVOICES = "true";
    const text = await pdf();
    expect(text).toContain("Invoicing");
    expect(text).toContain("IV1-1");
    expect(text).toContain("IV1-2");
    expect(text).toContain("Approved in Xero (ex GST)");
    expect(text).toContain("$30,000.00");
    expect(text).toContain("Still a draft in Xero (ex GST)");
    expect(text).toContain("$22,000.00");
  });
});
