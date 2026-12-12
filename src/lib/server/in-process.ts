import { cookies } from "next/headers";

import * as inProcessApi from "../../../api/_lib/in-process-api.js";

/**
 * The pages' door to their own API handlers (api/_lib/in-process-api.js), plus
 * one thing the handlers need that the pages don't hand them: the "I just
 * saved" marker cookie an hours write leaves behind
 * (api/_lib/time-entry-blobs.js → hoursReadOptions). Pages forward only the
 * session cookie; without the marker an in-process hours read could reuse a
 * listing from before the viewer's own save.
 *
 * The marker is not a credential — it can only make a read do more work.
 */
const WRITE_MARKER_COOKIE = "buhl_hw";

async function withWriteMarker(init: RequestInit | undefined): Promise<RequestInit | undefined> {
  let marker: string | undefined;
  try {
    marker = (await cookies()).get(WRITE_MARKER_COOKIE)?.value;
  } catch {
    return init; // outside a request (tests, build): nothing to forward
  }
  if (!marker || !/^\d{10,16}$/.test(marker)) return init;
  const headers = new Headers(init?.headers);
  const existing = headers.get("cookie") ?? "";
  if (existing.includes(`${WRITE_MARKER_COOKIE}=`)) return init;
  const cookie = existing ? `${existing}; ${WRITE_MARKER_COOKIE}=${marker}` : `${WRITE_MARKER_COOKIE}=${marker}`;
  const plain: Record<string, string> = {};
  headers.forEach((value, key) => {
    plain[key] = value;
  });
  plain.cookie = cookie;
  return { ...(init ?? {}), headers: plain };
}

/** fetch()-compatible: runs GET /api/<handler> in this process (see the CJS module). */
export async function inProcessFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  return inProcessApi.inProcessFetch(String(input), await withWriteMarker(init));
}
