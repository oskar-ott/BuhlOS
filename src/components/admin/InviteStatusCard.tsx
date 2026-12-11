"use client";

import { Button } from "@/components/ui/Button";
import { StatusChip } from "@/components/ui/StatusChip";
import { employeeStatusMarker } from "@/domains/employees/service";
import { inviteSummaryLine } from "@/domains/employees/format";
import { workerInviteMessage } from "@/domains/employees/invite-share";
import { OFFICE_APP_NAME } from "@/naming/brand";
import type { EmployeeRow } from "@/domains/employees/types";
import { InviteLinkShare } from "./InviteLinkShare";

interface InviteStatusCardProps {
  row: EmployeeRow;
  emailConfigured: boolean;
  busy: boolean;
  /** Fresh plaintext link, present only right after issue/resend. */
  freshLink: string | null;
  onResend: () => void;
  onRevoke: () => void;
}

/**
 * Invite lifecycle card (bible A8) — status, a one-line summary, and the two
 * operational actions: resend (which rotates the token and surfaces a fresh
 * link to copy — or, in the mobile view, Send via the phone's share sheet /
 * SMS) and revoke. Old tokens can never be retrieved, so the only way to get a
 * working link is to (re)issue one — that's the secure behaviour.
 */
export function InviteStatusCard({
  row,
  emailConfigured,
  busy,
  freshLink,
  onResend,
  onRevoke,
}: InviteStatusCardProps) {
  const { employee, invite } = row;
  const marker = employeeStatusMarker(employee, invite ?? null);
  const isActive = marker.key === "active";
  const isDisabled = marker.key === "disabled";
  const canRevoke =
    Boolean(invite) && invite!.status !== "revoked" && invite!.status !== "accepted";

  return (
    <section className="rounded-card border border-border bg-surface p-3">
      <div className="mb-2 flex items-center justify-between">
        <span className="font-mono text-[10.5px] uppercase tracking-wider text-text-muted">Invite</span>
        <StatusChip tone={marker.tone}>{marker.label}</StatusChip>
      </div>

      <p className="text-sm text-text-muted">
        {invite ? inviteSummaryLine(invite) : "No invite issued yet."}
      </p>

      {freshLink ? (
        <InviteLinkShare
          className="mt-3"
          link={freshLink}
          message={workerInviteMessage(employee.firstName, freshLink)}
          title={`${OFFICE_APP_NAME} invite`}
          phone={employee.phone}
          testId="invite-link-share"
        />
      ) : null}

      {!isActive && !isDisabled ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={onResend}>
            {invite ? (emailConfigured ? "Resend invite" : "Resend / copy link") : "Create invite link"}
          </Button>
          {canRevoke ? (
            <Button size="sm" variant="danger" disabled={busy} onClick={onRevoke}>
              Revoke
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
