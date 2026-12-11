import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * api/_lib/time-entry-blobs.js — the one reader every cross-worker hours view
 * goes through (docs/performance/load-time-plan-2026-12.md, P1/P1b/P2).
 *
 * What must hold, because hours feed pay:
 *   - a file is only served from memory when its content was PROVEN to be the
 *     listed version; anything else is downloaded again;
 *   - a listing is only reused when the caller asked for that, and never one
 *     from before a write this instance or this browser knows about;
 *   - the default (no options) is what it always was: list afresh.
 */
const requireFromHere = createRequire(import.meta.url);
const sdkPath = requireFromHere.resolve("@vercel/blob");
const modPath = requireFromHere.resolve("../../../api/_lib/time-entry-blobs.js");

type Listed = { pathname: string; url: string; size: number; uploadedAt: string };
type Mod = {
  listTimeEntryBlobs: (o?: { maxAgeMs?: number; notBefore?: number }) => Promise<Listed[]>;
  readTimeEntryBlobs: (b: Listed[]) => Promise<Array<Record<string, unknown> | null>>;
  noteHoursWrite: (p?: string) => void;
  markHoursWriteOnResponse: (req: unknown, res: unknown) => void;
  hoursReadOptions: (req: unknown) => { maxAgeMs: number; notBefore: number };
  DISPLAY_LISTING_MAX_AGE_MS: number;
  WRITE_MARKER_COOKIE: string;
  __resetForTests: () => void;
  __contentCacheSize: () => number;
};

const T0 = Date.parse("2026-12-11T02:00:00.000Z");
const OLD = "2026-12-01T00:00:00.000Z"; // long past any CDN lag

let mod: Mod;
let store: Map<string, { text: string; uploadedAt: string }>;
let listCalls: number;
let fetchCalls: string[];
let fetchGate: Promise<void> | null;
let maxConcurrent: number;

const pathOf = (uid: string, date: string) => `users/${uid}/time-entries/${date}.json`;
function put(uid: string, date: string, doc: Record<string, unknown>, uploadedAt = OLD) {
  store.set(pathOf(uid, date), { text: JSON.stringify(doc), uploadedAt });
}
function listed(): Listed[] {
  return [...store.entries()].map(([pathname, v]) => ({
    pathname,
    url: `https://store.test/${pathname}`,
    size: Buffer.byteLength(v.text, "utf8"),
    uploadedAt: v.uploadedAt,
  }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  store = new Map();
  listCalls = 0;
  fetchCalls = [];
  fetchGate = null;
  maxConcurrent = 0;
  let active = 0;
  requireFromHere.cache[sdkPath] = {
    id: sdkPath,
    filename: sdkPath,
    loaded: true,
    exports: {
      list: async () => {
        listCalls += 1;
        return { blobs: listed(), hasMore: false };
      },
    },
  } as unknown as NodeJS.Module;
  vi.stubGlobal("fetch", async (input: string) => {
    const pathname = decodeURIComponent(new URL(String(input)).pathname.slice(1));
    fetchCalls.push(pathname);
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    try {
      if (fetchGate) await fetchGate;
      else await Promise.resolve();
      const hit = store.get(pathname);
      if (!hit) return new Response("not found", { status: 404 });
      return new Response(hit.text, { status: 200 });
    } finally {
      active -= 1;
    }
  });
  delete requireFromHere.cache[modPath];
  mod = requireFromHere(modPath) as Mod;
  mod.__resetForTests();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  delete requireFromHere.cache[sdkPath];
  delete requireFromHere.cache[modPath];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("listing", () => {
  it("lists afresh on every call when the caller passes no options", async () => {
    put("u1", "2026-12-10", { id: "a" });
    await mod.listTimeEntryBlobs();
    await mod.listTimeEntryBlobs();
    expect(listCalls).toBe(2);
  });

  it("shares one listing between callers that arrive together", async () => {
    put("u1", "2026-12-10", { id: "a" });
    const [a, b] = await Promise.all([mod.listTimeEntryBlobs(), mod.listTimeEntryBlobs()]);
    expect(listCalls).toBe(1);
    expect(a).not.toBe(b); // each caller owns its array
  });

  it("lets a display read reuse a recent listing, and stops once it is too old", async () => {
    put("u1", "2026-12-10", { id: "a" });
    const opts = { maxAgeMs: mod.DISPLAY_LISTING_MAX_AGE_MS };
    await mod.listTimeEntryBlobs(opts);
    vi.setSystemTime(T0 + 10_000);
    await mod.listTimeEntryBlobs(opts);
    expect(listCalls).toBe(1);
    vi.setSystemTime(T0 + mod.DISPLAY_LISTING_MAX_AGE_MS + 1);
    await mod.listTimeEntryBlobs(opts);
    expect(listCalls).toBe(2);
  });

  it("never reuses a listing from before a write on this instance", async () => {
    put("u1", "2026-12-10", { id: "a" });
    const opts = { maxAgeMs: mod.DISPLAY_LISTING_MAX_AGE_MS };
    await mod.listTimeEntryBlobs(opts);
    vi.setSystemTime(T0 + 1_000);
    put("u2", "2026-12-10", { id: "b" });
    mod.noteHoursWrite(pathOf("u2", "2026-12-10"));
    vi.setSystemTime(T0 + 1_500);
    const after = await mod.listTimeEntryBlobs(opts);
    expect(listCalls).toBe(2);
    expect(after.map((b) => b.pathname)).toContain(pathOf("u2", "2026-12-10"));
  });

  it("does not keep a listing that was already in flight when the write landed", async () => {
    put("u1", "2026-12-10", { id: "a" });
    const opts = { maxAgeMs: mod.DISPLAY_LISTING_MAX_AGE_MS };
    const early = mod.listTimeEntryBlobs(opts); // started before the write
    mod.noteHoursWrite(pathOf("u1", "2026-12-10"));
    await early;
    vi.setSystemTime(T0 + 500);
    await mod.listTimeEntryBlobs(opts);
    expect(listCalls).toBe(2);
  });

  it("never reuses a listing from before this browser's own save (the marker cookie)", async () => {
    put("u1", "2026-12-10", { id: "a" });
    await mod.listTimeEntryBlobs({ maxAgeMs: mod.DISPLAY_LISTING_MAX_AGE_MS });
    // Another instance saved at T0+2s and told the browser; the browser reads at T0+4s.
    vi.setSystemTime(T0 + 4_000);
    const req = { headers: { cookie: `buhl_session=x; ${mod.WRITE_MARKER_COOKIE}=${T0 + 2_000}` } };
    const opts = mod.hoursReadOptions(req);
    expect(opts.notBefore).toBeGreaterThan(T0 + 2_000);
    await mod.listTimeEntryBlobs(opts);
    expect(listCalls).toBe(2);
    // …and the listing made for that read serves the rest of the same page.
    await mod.listTimeEntryBlobs(mod.hoursReadOptions(req));
    expect(listCalls).toBe(2);
  });

  it("treats a missing or malformed marker as no marker, and a future one as now", () => {
    expect(mod.hoursReadOptions({ headers: {} }).notBefore).toBe(0);
    expect(mod.hoursReadOptions({ headers: { cookie: `${mod.WRITE_MARKER_COOKIE}=abc` } }).notBefore).toBe(0);
    const future = mod.hoursReadOptions({ headers: { cookie: `${mod.WRITE_MARKER_COOKIE}=${T0 + 60_000}` } });
    expect(future.notBefore).toBe(T0);
  });
});

describe("content", () => {
  it("downloads a settled file once and serves the unchanged version from memory", async () => {
    put("u1", "2026-12-01", { id: "a", totalHours: 8 });
    const first = await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    const second = await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    expect(fetchCalls).toHaveLength(1);
    expect(second[0]).toEqual({ id: "a", totalHours: 8 });
    // Each reader owns what it gets — one may mutate without changing the next.
    (first[0] as Record<string, unknown>).totalHours = 99;
    const third = await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    expect(third[0]).toEqual({ id: "a", totalHours: 8 });
  });

  it("downloads again when the listing shows a new upload", async () => {
    put("u1", "2026-12-01", { id: "a", totalHours: 8 });
    await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    put("u1", "2026-12-01", { id: "a", totalHours: 6 }, "2026-12-02T00:00:00.000Z");
    const again = await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    expect(fetchCalls).toHaveLength(2);
    expect(again[0]).toEqual({ id: "a", totalHours: 6 });
  });

  it("does not keep a just-written file whose content can't be proven to be that write", async () => {
    // Uploaded 20 s ago, content carries no storage stamp: could be the CDN's
    // previous copy. Served (as before) but never kept.
    put("u1", "2026-12-11", { id: "a" }, new Date(T0 - 20_000).toISOString());
    await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    expect(fetchCalls).toHaveLength(2);
    expect(mod.__contentCacheSize()).toBe(0);
  });

  it("keeps a just-written file when its storage stamp matches the upload", async () => {
    const at = new Date(T0 - 20_000).toISOString();
    put("u1", "2026-12-11", { id: "a", __updatedAt: at }, at);
    await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    expect(fetchCalls).toHaveLength(1);
  });

  it("does not keep a stale copy served in place of a fresh overwrite", async () => {
    // The listing says: overwritten 10 s ago. The CDN still hands back the
    // previous version (older stamp, same size).
    const oldAt = new Date(T0 - 3_600_000).toISOString();
    const text = JSON.stringify({ id: "a", status: "submitted", __updatedAt: oldAt });
    store.set(pathOf("u1", "2026-12-11"), { text, uploadedAt: new Date(T0 - 10_000).toISOString() });
    await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    expect(mod.__contentCacheSize()).toBe(0);
  });

  it("drops the kept copy of a file this instance writes", async () => {
    put("u1", "2026-12-01", { id: "a" });
    await mod.readTimeEntryBlobs(await mod.listTimeEntryBlobs());
    expect(mod.__contentCacheSize()).toBe(1);
    mod.noteHoursWrite(pathOf("u1", "2026-12-01"));
    expect(mod.__contentCacheSize()).toBe(0);
  });

  it("answers null for a file that can't be read, aligned with the listing", async () => {
    put("u1", "2026-12-01", { id: "a" });
    const blobs = await mod.listTimeEntryBlobs();
    blobs.push({ pathname: pathOf("u9", "2026-12-01"), url: "https://store.test/" + pathOf("u9", "2026-12-01"), size: 10, uploadedAt: OLD });
    const out = await mod.readTimeEntryBlobs(blobs);
    expect(out).toEqual([{ id: "a" }, null]);
  });

  it("shares one download between readers and never opens more than 64 at once", async () => {
    for (let i = 0; i < 200; i++) put(`u${i}`, "2026-12-01", { id: `e${i}` });
    let open!: () => void;
    fetchGate = new Promise<void>((r) => (open = r));
    const blobs = await mod.listTimeEntryBlobs();
    const a = mod.readTimeEntryBlobs(blobs);
    const b = mod.readTimeEntryBlobs(blobs);
    await new Promise((r) => setImmediate(r));
    open();
    const [ra, rb] = await Promise.all([a, b]);
    expect(fetchCalls).toHaveLength(200);
    expect(maxConcurrent).toBe(64);
    expect(ra).toEqual(rb);
    expect(ra[0]).not.toBe(rb[0]);
  });
});

describe("the write marker", () => {
  function fakeRes() {
    const headers: Record<string, unknown> = {};
    return {
      headers,
      headersSent: false,
      setHeader(k: string, v: unknown) { headers[k] = v; },
      getHeader(k: string) { return headers[k]; },
      json(body: unknown) { void body; return this; },
    };
  }

  it("stamps the answer to a write at the moment it answers", () => {
    const res = fakeRes();
    mod.markHoursWriteOnResponse({ method: "POST" }, res);
    expect(res.headers["Set-Cookie"]).toBeUndefined();
    vi.setSystemTime(T0 + 3_000);
    res.json({ ok: true });
    const cookie = String(res.headers["Set-Cookie"]);
    expect(cookie).toContain(`${mod.WRITE_MARKER_COOKIE}=${T0 + 3_000}`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Max-Age=120");
  });

  it("keeps a cookie the handler already set, and leaves reads alone", () => {
    const res = fakeRes();
    res.setHeader("Set-Cookie", "buhl_session=abc; Path=/");
    mod.markHoursWriteOnResponse({ method: "PATCH" }, res);
    res.json({});
    expect(res.headers["Set-Cookie"]).toHaveLength(2);

    const read = fakeRes();
    mod.markHoursWriteOnResponse({ method: "GET" }, read);
    read.json({});
    expect(read.headers["Set-Cookie"]).toBeUndefined();
  });
});
