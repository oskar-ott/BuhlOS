import { OFFICE_APP_NAME } from "@/naming/brand";

/**
 * Sending an invite link from a phone (owner pull 2026-12-11: "admins and
 * project managers need to be able to send the invite link via the mobile
 * view"). The office surface already issues the link; on a phone the only way
 * out was Copy → switch app → paste. These pure helpers build the text for the
 * phone's own share sheet (Messages, WhatsApp…) and the plain-SMS fallback.
 *
 * Nothing is sent by BuhlOS here — the admin's phone sends it, from their own
 * number, to whoever they pick. The link is the only secret and it already
 * lives in the admin's view.
 */

/** Message for a single worker's invite. First name only — site language. */
export function workerInviteMessage(firstName: string | null | undefined, link: string): string {
  const name = (firstName ?? "").trim();
  const greeting = name ? `Hi ${name}, here's` : "Here's";
  return `${greeting} your ${OFFICE_APP_NAME} invite. Open it on your phone to set up your login: ${link}`;
}

/** Message for the crew sign-up link (the group-chat link). */
export function crewSignupMessage(link: string): string {
  return `Sign up to ${OFFICE_APP_NAME} here — open it on your phone: ${link}`;
}

/**
 * `sms:` href that opens the phone's Messages app with the body filled in.
 * The `?&body=` form is the one both iOS (`&body`) and Android (`?body`)
 * accept. Phone is digits and a leading + only; an empty/garbage phone
 * still yields a valid href (the admin picks the recipient).
 */
export function smsHref(phone: string | null | undefined, body: string): string {
  const raw = (phone ?? "").trim();
  const digits = raw.replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
  return `sms:${digits}?&body=${encodeURIComponent(body)}`;
}
