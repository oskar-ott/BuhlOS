import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { crewSignupMessage, smsHref, workerInviteMessage } from "./invite-share";
import { InviteLinkShare } from "@/components/admin/InviteLinkShare";

const LINK = "https://example.test/phil/invite/abc123";

describe("invite share messages", () => {
  it("greets the worker by first name and carries the link", () => {
    const msg = workerInviteMessage("Liam", LINK);
    expect(msg).toMatch(/^Hi Liam, here's your BuhlOS invite/);
    expect(msg).toContain(LINK);
  });

  it("drops the greeting when no first name is known (never invents one)", () => {
    expect(workerInviteMessage("  ", LINK)).toMatch(/^Here's your BuhlOS invite/);
    expect(workerInviteMessage(null, LINK)).toMatch(/^Here's your BuhlOS invite/);
  });

  it("crew sign-up message carries the link", () => {
    expect(crewSignupMessage(LINK)).toContain(LINK);
    expect(crewSignupMessage(LINK)).toContain("BuhlOS");
  });
});

describe("smsHref", () => {
  it("addresses the cleaned number and encodes the body (iOS + Android form)", () => {
    const href = smsHref("0412 345 678", "Hi & welcome: " + LINK);
    expect(href.startsWith("sms:0412345678?&body=")).toBe(true);
    expect(decodeURIComponent(href.split("body=")[1]!)).toBe("Hi & welcome: " + LINK);
  });

  it("keeps a leading + only", () => {
    expect(smsHref("+61 412-345-678", "x")).toBe("sms:+61412345678?&body=x");
  });

  it("still yields a usable href with no number (the sender picks the recipient)", () => {
    expect(smsHref(null, "x")).toBe("sms:?&body=x");
  });
});

describe("InviteLinkShare (server render)", () => {
  it("renders the link and Copy; Send appears when the worker's mobile is on file", () => {
    const html = renderToString(
      createElement(InviteLinkShare, {
        link: LINK,
        message: workerInviteMessage("Liam", LINK),
        title: "BuhlOS invite",
        phone: "0412345678",
      })
    );
    expect(html).toContain(LINK);
    expect(html).toContain("Copy");
    expect(html).toContain('data-testid="invite-link-send"');
    // Phone path only — desktop keeps Copy alone.
    expect(html).toMatch(/md:hidden[^"]*" data-testid="invite-link-send"|data-testid="invite-link-send"[^>]*md:hidden/);
  });

  it("no Send button without a share sheet or a mobile number (no dead button)", () => {
    const html = renderToString(
      createElement(InviteLinkShare, {
        link: LINK,
        message: workerInviteMessage("Liam", LINK),
        title: "BuhlOS invite",
        phone: null,
      })
    );
    expect(html).toContain("Copy");
    expect(html).not.toContain("invite-link-send");
  });
});
