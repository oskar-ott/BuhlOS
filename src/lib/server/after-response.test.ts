import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * api/_lib/after-response.js — best-effort bookkeeping after the answer where
 * the platform can keep the function alive for it, awaited as before where it
 * can't. The second half is the safety rule: nothing is ever just left running.
 */
const requireFromHere = createRequire(import.meta.url);
const { afterResponse } = requireFromHere("../../../api/_lib/after-response.js") as {
  afterResponse: (task: () => Promise<unknown>) => Promise<"deferred" | "awaited">;
};
const CONTEXT = Symbol.for("@vercel/request-context");
const g = globalThis as unknown as Record<symbol, unknown>;

afterEach(() => {
  delete g[CONTEXT];
  vi.restoreAllMocks();
});

describe("afterResponse", () => {
  it("awaits the task when the platform offers no way to outlive the answer", async () => {
    let done = false;
    const mode = await afterResponse(async () => {
      await new Promise((r) => setTimeout(r, 5));
      done = true;
    });
    expect(mode).toBe("awaited");
    expect(done).toBe(true);
  });

  it("hands the task to the platform and returns without waiting for it", async () => {
    const held: Promise<unknown>[] = [];
    g[CONTEXT] = { get: () => ({ waitUntil: (p: Promise<unknown>) => held.push(p) }) };
    let done = false;
    const mode = await afterResponse(async () => {
      await new Promise((r) => setTimeout(r, 5));
      done = true;
    });
    expect(mode).toBe("deferred");
    expect(done).toBe(false);
    expect(held).toHaveLength(1);
    await held[0];
    expect(done).toBe(true);
  });

  it("never rejects — a failed task is logged, whichever way it ran", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(afterResponse(async () => { throw new Error("boom"); })).resolves.toBe("awaited");
    const held: Promise<unknown>[] = [];
    g[CONTEXT] = { get: () => ({ waitUntil: (p: Promise<unknown>) => held.push(p) }) };
    await expect(afterResponse(async () => { throw new Error("boom"); })).resolves.toBe("deferred");
    await expect(held[0]).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("falls back to awaiting when the platform hook itself throws", async () => {
    g[CONTEXT] = { get: () => ({ waitUntil: () => { throw new Error("no context"); } }) };
    let runs = 0;
    const mode = await afterResponse(async () => { runs += 1; });
    expect(mode).toBe("awaited");
    expect(runs).toBe(1);
  });
});
