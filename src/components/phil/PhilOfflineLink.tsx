"use client";

import Link from "next/link";
import type { Route } from "next";
import type { ComponentProps, MouseEvent } from "react";
import { isOnline as defaultIsOnline } from "@/domains/phil/online";
import { decidePhilLinkNavigation } from "@/domains/phil/offline-link";
import { warmPhilPageCache } from "@/domains/phil/page-cache";

// Accept a plain string href as well as a typed Route (Next's typed-routes
// generic doesn't survive ComponentProps<typeof Link>); mirrors PhilBackLink's
// own `Route | string`. All Phil internal links are string paths.
/** How long after an online tap the destination's offline copy is fetched. */
export const OFFLINE_WARM_DELAY_MS = 4000;

type LinkProps = Omit<ComponentProps<typeof Link>, "href"> & { href: Route | string };

/**
 * Drop-in replacement for Next's <Link> on Phil internal navigation.
 *
 * Renders the exact same anchor (href, className, aria-* all forwarded — the
 * smoke/render specs that assert `href="/phil/..."` keep passing), but fixes
 * offline in-app navigation (#575 follow-up):
 *
 *   - OFFLINE at click → preventDefault + window.location.assign(href): a real
 *     document navigation, which /sw.js serves from the cached '-pages' entry
 *     (or the offline fallback). A plain Next soft-nav would issue an RSC fetch
 *     the SW doesn't intercept → a dead tap with no signal.
 *   - ONLINE at click → let Next soft-nav proceed (snappy), and — a few seconds
 *     later, so it never competes with the navigation — fire-and-forget warm
 *     the destination HTML into the page cache so it's available offline next
 *     time. No RSC/API caching.
 *
 * Modified clicks (new tab / middle-click / cmd-click), non-string hrefs, and
 * non-"_self" targets are left entirely to the browser — see
 * {@link decidePhilLinkNavigation}.
 */
export function PhilOfflineLink({ href, target, onClick, ...rest }: LinkProps) {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    // Preserve any caller-supplied onClick first (it may preventDefault).
    onClick?.(event);

    const action = decidePhilLinkNavigation({
      online: defaultIsOnline(),
      hrefIsString: typeof href === "string",
      modifierKey: event.metaKey || event.ctrlKey || event.shiftKey || event.altKey,
      primaryButton: event.button === 0,
      defaultPrevented: event.defaultPrevented,
      selfTarget: !target || target === "_self",
    });

    if (action === "hard-navigate") {
      event.preventDefault();
      window.location.assign(href as string);
    } else if (action === "soft-warm") {
      // The offline copy is a second full render of the page being opened.
      // Asked for at the tap it competed with the navigation itself for a
      // site phone's bandwidth and for the server; a few seconds later it
      // costs the worker nothing they can feel. Still fire-and-forget.
      const warmHref = href as string;
      window.setTimeout(() => void warmPhilPageCache(warmHref), OFFLINE_WARM_DELAY_MS);
    }
    // "browser-default": do nothing — let Next/the browser handle it.
  }

  return <Link href={href as Route} target={target} onClick={handleClick} {...rest} />;
}
