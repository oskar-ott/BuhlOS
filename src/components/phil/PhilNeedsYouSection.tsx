import { loadHeldCalibrationsInProcess } from "../../../api/_lib/phil-page-data.js";
import { TagsExpiringCalibrationsResponseSchema } from "@/domains/gear/schema";
import type { ExpiringCalibration } from "@/domains/gear/types";
import { buildPhilNeedsYou } from "@/domains/phil/needs-you";
import type { TimeEntry } from "@/domains/timesheets/types";
import { PhilNeedsYouFeed } from "./PhilNeedsYouFeed";
import { PhilSkeleton } from "./ui/PhilSkeleton";

/**
 * Streamed "Needs you" section for /phil/my-day.
 *
 * The My Day hero, week strip and log-hours sheet all render from the page's
 * first data wave (entries + jobs + profile). The "Needs you" feed, however,
 * needs a SECOND wave — the held-gear calibration lapses (read in-process
 * since 2026-11-01; it was GET /api/tags-expiring). Each /api/* call was a
 * serverless + Blob round-trip (~1.3–2.1s warm; #670), so awaiting this second
 * wave before the page returns added a full extra hop to every My Day open.
 *
 * Rendering this section as an async server component INSIDE a <Suspense>
 * boundary lets the page flush the actionable shell immediately (one wave) and
 * stream the feed in when its data lands — the constitution's "app shell first,
 * then progressively load" / "never a blank screen". The hero's top-priority
 * "fix-rejected" state is unaffected: rejected hours come from `entries` (wave
 * one), which the page already has, so the page computes the hero itself.
 *
 * Honesty (P7): every item is real (buildPhilNeedsYou); the fallback is a plain
 * loading shimmer, never a fabricated row, and an empty result still renders the
 * feed's honest "nothing needs you" state.
 */
export async function PhilNeedsYouSection({
  cookieValue,
  viewerId,
  entries,
  calibrationsLoad,
}: {
  cookieValue: string | undefined;
  viewerId: string | null;
  entries: ReadonlyArray<TimeEntry>;
  /** The held-gear read, already under way (the page starts it beside its
   *  first wave instead of after it). Omitted → loaded here. */
  calibrationsLoad?: ReturnType<typeof loadHeldCalibrations>;
}) {
  const calibrations = await (calibrationsLoad ?? loadHeldCalibrations(cookieValue));
  const items = buildPhilNeedsYou({ viewerId, entries, calibrations });
  return <PhilNeedsYouFeed items={items} />;
}

/** Honest loading shimmer for the streamed feed — a heading bar + two faint
 *  rows. Never implies specific items; resolves to the real feed (or its honest
 *  empty state) when the second data wave lands. */
export function PhilNeedsYouSectionFallback() {
  return (
    <section aria-label="Needs you" aria-busy="true" aria-live="polite">
      <span className="sr-only">Checking what needs you…</span>
      <PhilSkeleton className="mb-3 h-4 w-24" />
      <div className="space-y-2">
        <PhilSkeleton className="h-12 w-full rounded-card" />
        <PhilSkeleton className="h-12 w-full rounded-card" />
      </div>
    </section>
  );
}

/**
 * Expiring/expired calibrations on gear THIS worker holds (#305) — read
 * in-process (api/_lib/phil-page-data.js loadHeldCalibrationsInProcess), the
 * same rules and shared computation as GET /api/tags-expiring, without the
 * HTTP hop to a second function (2026-11-01, "it's really slow to use").
 * FAILS SOFT: any error → empty list, never a blanked feed.
 */
export async function loadHeldCalibrations(
  cookieValue: string | undefined,
): Promise<ExpiringCalibration[]> {
  try {
    const calibrations = await loadHeldCalibrationsInProcess(cookieValue);
    const parsed = TagsExpiringCalibrationsResponseSchema.safeParse({ calibrations });
    if (!parsed.success) return [];
    return parsed.data.calibrations ?? [];
  } catch {
    return [];
  }
}
