"use client";

import { useEffect, useState } from "react";
import { Check, Copy, Send } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/cn";
import { smsHref } from "@/domains/employees/invite-share";

interface InviteLinkShareProps {
  /** The absolute invite / sign-up URL. */
  link: string;
  /** The ready-to-send message (must contain the link). */
  message: string;
  /** Share-sheet title (some targets, e.g. email, use it as the subject). */
  title: string;
  /** Worker's mobile, when on file — the SMS fallback addresses it. */
  phone?: string | null;
  testId?: string;
  className?: string;
}

/**
 * Whether this browser has a share sheet (Web Share API). False on the server
 * and on the first client render, so hydration agrees; flips after mount.
 */
export function useCanShare(): boolean {
  const [canShare, setCanShare] = useState(false);
  useEffect(() => {
    setCanShare(typeof navigator !== "undefined" && typeof navigator.share === "function");
  }, []);
  return canShare;
}

/** True when the share sheet was dismissed by the user (not a failure). */
export function isShareAbort(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/**
 * An invite link with Copy and — in the mobile view — Send.
 *
 * Send opens the phone's own share sheet (Web Share API: Messages, WhatsApp,
 * email…) with the message and link filled in. Where the browser has no share
 * sheet but we have the worker's mobile, it opens Messages addressed to them
 * instead (`sms:`). With neither, Send isn't rendered — no dead button (P7).
 *
 * Send is `md:hidden`: it's the phone path, matching the admin mobile tab bar's
 * breakpoint. Desktop keeps Copy exactly as before. Share support is detected
 * after mount so the server render and the first client render agree.
 */
export function InviteLinkShare({ link, message, title, phone, testId, className }: InviteLinkShareProps) {
  const canShare = useCanShare();
  const [copied, setCopied] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const hasPhone = Boolean(phone && phone.trim());
  const showSend = canShare || hasPhone;

  async function copy() {
    setNote(null);
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      setNote("Couldn't copy — long-press the link instead.");
    }
  }

  async function send() {
    setNote(null);
    if (canShare) {
      try {
        await navigator.share({ title, text: message });
        return;
      } catch (err) {
        // The admin closed the share sheet — nothing to do.
        if (isShareAbort(err)) return;
        // Share sheet failed for another reason: fall through to SMS / copy.
      }
    }
    if (hasPhone) {
      window.location.href = smsHref(phone, message);
      return;
    }
    await copy();
  }

  return (
    <div className={cn("space-y-2", className)} data-testid={testId}>
      <div className="flex flex-wrap items-center gap-2">
        <input
          readOnly
          value={link}
          aria-label="Invite link"
          onFocus={(e) => e.currentTarget.select()}
          className="min-w-0 flex-1 basis-full rounded-card border border-border bg-surface px-2 py-1.5 font-mono text-xs text-text outline-none sm:basis-0"
        />
        {showSend ? (
          <Button size="sm" onClick={send} className="flex-1 md:hidden" data-testid="invite-link-send">
            <Send className="h-4 w-4" aria-hidden="true" />
            Send
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          onClick={copy}
          className={cn(showSend ? "flex-1 md:flex-none" : "")}
        >
          {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      {note ? (
        <p className="text-xs text-text-muted" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}
