import { validEmail } from "./logic.ts";
import type { CalEvent, MailMessage } from "./model.ts";

/** An iCalendar TEXT value (RFC 5545 3.3.11): backslash, semicolon, comma and line breaks escaped. */
export function icalText(value: string): string {
  return (
    value
      .replace(/\\/g, "\\\\")
      .replace(/;/g, "\\;")
      .replace(/,/g, "\\,")
      .replace(/\r\n|\r|\n/g, "\\n")
      // Other control characters are dropped, as in the calendar feed (calendar-feed.ts icsText).
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
  );
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** The address to share with, or null. The invitation is delivered as soon as it is saved in Sent. */
export function shareAddress(value: string): string | null {
  const email = value.trim().toLowerCase();
  return validEmail(email) && email.length <= 254 ? email : null;
}

/** An iTIP REQUEST the owner can send. The event details are the body. Delivery seals it when the recipient has a key. */
export function shareRequest(
  event: CalEvent,
  from: { name: string; email: string },
  to: string,
  id: string,
  now = new Date(),
): MailMessage {
  const toEmail = shareAddress(to);
  if (!toEmail) throw new Error("Enter an email address to share with.");
  const uid = (event.uid || event.id).replace(/[\r\n]/g, "");
  const dates = (list: string[] | undefined) =>
    (list ?? []).filter((date) => Number.isFinite(Date.parse(date))).map((date) => stamp(new Date(date)));
  const body = [
    "BEGIN:VCALENDAR",
    "PRODID:-//Cumulus//Mail//EN",
    "METHOD:REQUEST",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    // RFC 5545 requires DTSTAMP in every VEVENT; strict clients drop an iTIP REQUEST without it.
    `DTSTAMP:${stamp(now)}`,
    // Only date characters: a sort read from a received invite may hold anything, a lone CR included.
    `DTSTART:${event.sort.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z").replace(/[^0-9TZ]/g, "")}`,
    // A recurring event is shared as one: its rule and exceptions go along (the feed's checks).
    event.rrule && /^[A-Z0-9=;,:+-]+$/i.test(event.rrule) ? `RRULE:${event.rrule}` : "",
    ...dates(event.exdates).map((date) => `EXDATE:${date}`),
    ...dates(event.rdates).map((date) => `RDATE:${date}`),
    `SUMMARY:${icalText(event.title)}`,
    `ORGANIZER:mailto:${from.email}`,
    `ATTENDEE:mailto:${toEmail}`,
    event.where ? `LOCATION:${icalText(event.where)}` : "",
    "END:VEVENT",
    "END:VCALENDAR",
  ]
    .filter(Boolean)
    .join("\r\n");
  return {
    id,
    threadId: id,
    folder: "sent",
    from,
    to: [{ name: toEmail, email: toEmail }],
    cc: [],
    subject: `Invitation: ${event.title}`.slice(0, 200),
    body,
    at: new Date().toISOString(),
    unread: false,
    starred: false,
    labels: [],
  };
}
