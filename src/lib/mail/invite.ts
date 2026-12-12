import type { CalEvent } from "./model.ts";
import { describeRule, parseRRule } from "./recurrence.ts";

function unfold(text: string): string[] {
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && lines.length) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

/**
 * A property's value: `NAME:value` or `NAME;PARAM=x;PARAM="a:b":value`. The value
 * is everything after the first colon outside quoted parameters, so a colon
 * inside the value (a title like "Q4 review: budget") is kept.
 */
function field(lines: string[], name: string): string {
  const pattern = new RegExp(`^${name}((?:;(?:"[^"]*"|[^:";])*)*):(.*)$`, "i");
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match) return (match[2] ?? "").trim().replace(/^mailto:/i, "").trim();
  }
  return "";
}

/**
 * The first VEVENT's own property lines. VTIMEZONE comes before it in Outlook and Google invites and
 * carries its own DTSTART (1601/1970) and a yearly RRULE; a nested VALARM has its own SUMMARY.
 * Neither may be read as the event's. Calendar-level lines (METHOD) are read from the whole text.
 */
function eventLines(lines: string[]): string[] {
  const out: string[] = [];
  let inEvent = false;
  let depth = 0;
  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (!inEvent) {
      inEvent = upper === "BEGIN:VEVENT";
      continue;
    }
    if (depth === 0 && upper === "END:VEVENT") break;
    if (upper.startsWith("BEGIN:")) depth += 1;
    else if (upper.startsWith("END:")) depth = Math.max(0, depth - 1);
    else if (depth === 0) out.push(line);
  }
  return out;
}

/** RFC 5545 TEXT unescaping for a one-line field: `\,` `\;` `\\` become the character, `\n` a space. */
function textValue(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_, char: string) => (char === "n" || char === "N" ? " " : char)).replace(/\s+/g, " ").trim();
}

/** Offset (ms) of an IANA zone at a UTC instant, from Intl. Null for an unknown zone. */
function zoneOffset(zone: string, utcMs: number): number | null {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(new Date(utcMs));
  } catch {
    return null;
  }
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Wall-clock time in `zone` to a UTC instant (two passes cover DST edges). */
function zonedToUtc(wallMs: number, zone: string): number | null {
  const first = zoneOffset(zone, wallMs);
  if (first === null) return null;
  const second = zoneOffset(zone, wallMs - first);
  return wallMs - (second ?? first);
}

function whenLabel(line: string): { label: string; sort: string } {
  // Everything up to the first colon outside quoted parameters. Each character is either inside a
  // quoted run or a plain non-colon, so the match is linear: the old `[^:]*(?:"[^"]*"[^:]*)*` let both
  // parts take a quote and backtracked exponentially (one invite line froze the reader's tab).
  const value = line.replace(/^(?:"[^"]*"|[^:"])*:/, "").trim();
  const match = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/);
  if (!match) return { label: value || line, sort: value || line };
  const [, y, mo, d, h = "00", mi = "00", sec = "00", z] = match;
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec));
  const zone = /;TZID=("?)([^;:"]+)\1/i.exec(line)?.[2];
  // A floating or all-day time has no zone; it is shown as written, labelled UTC like before.
  const utc = !z && zone && match[4] !== undefined ? zonedToUtc(wall, zone) ?? wall : wall;
  const iso = new Date(utc).toISOString();
  return { label: `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`, sort: iso };
}

/** Read a single VEVENT from an invite body or a text/calendar part. */
export function parseInvite(text: string): CalEvent | null {
  if (!/BEGIN:VCALENDAR/i.test(text) || !/BEGIN:VEVENT/i.test(text)) return null;
  const all = unfold(text);
  // A REPLY is someone's answer to an invite, and a CANCEL calls the meeting off (RFC 5546 3.2.5): neither
  // is an invite to add to the calendar or answer.
  const method = field(all, "METHOD").toUpperCase();
  if (method === "REPLY" || method === "CANCEL") return null;
  const lines = eventLines(all);
  const title = textValue(field(lines, "SUMMARY"));
  if (!title) return null;
  const start = lines.find((line) => line.toUpperCase().startsWith("DTSTART"));
  const when = whenLabel(start ?? "");
  const rawUid = field(lines, "UID");
  const uid = rawUid || title;
  const organizer = field(lines, "ORGANIZER");
  const rule = field(lines, "RRULE");
  const parsedRule = rule ? parseRRule(rule) : null;
  // EXDATE and RDATE lines may repeat and hold comma-separated values; each keeps its line's TZID.
  // RDATE;VALUE=PERIOD values (start/end) are not supported and are skipped.
  const dateList = (name: "EXDATE" | "RDATE"): string[] => {
    const out: string[] = [];
    for (const line of lines.filter((item) => new RegExp(`^${name}[;:]`, "i").test(item))) {
      const params = line.slice(0, line.indexOf(":", line.search(/[;:]/)) + 1);
      if (/VALUE=PERIOD/i.test(params)) continue;
      for (const value of line.slice(params.length).split(",")) {
        const iso = whenLabel(`${params.replace(/:$/, "")}:${value.trim()}`).sort;
        if (/^\d{4}-\d{2}-\d{2}T/.test(iso)) out.push(iso);
      }
    }
    return [...new Set(out)].slice(0, 100);
  };
  const exdates = dateList("EXDATE");
  const rdates = dateList("RDATE");
  return {
    id: `ics-${uid.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 60) || "event"}`,
    title: title.slice(0, 200),
    whenLabel: parsedRule ? `${when.label} · ${describeRule(parsedRule)}` : when.label,
    where: textValue(field(lines, "LOCATION")).slice(0, 200),
    with: organizer.slice(0, 200) || "Calendar invite",
    sort: when.sort,
    ...(parsedRule ? { rrule: rule.slice(0, 300) } : {}),
    ...((parsedRule || rdates.length) && exdates.length ? { exdates } : {}),
    ...(rdates.length ? { rdates } : {}),
    ...(rawUid ? { uid: rawUid.slice(0, 300) } : {}),
    ...(/^[^\s@]+@[^\s@]+$/.test(organizer) ? { organizer: organizer.toLowerCase().slice(0, 320) } : {}),
  };
}

export type PartStat = "ACCEPTED" | "TENTATIVE" | "DECLINED";

/** RFC 5545 TEXT escaping; every line break (CRLF, lone CR or LF) becomes `\n`, other controls are dropped. */
function icsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

/** RFC 5545 §3.1: at most 75 octets per line, continued with CRLF + space, never inside a character. */
export function foldIcs(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const ch of line) {
    const bytes = encoder.encode(ch).length;
    if (size + bytes > (parts.length === 0 ? 75 : 74)) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += ch;
    size += bytes;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

function icsStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** RFC 5546 iTIP REPLY for one attendee. CRLF lines, ready to put in a message body. */
export function buildReply(
  event: CalEvent,
  attendee: { name: string; email: string },
  partstat: PartStat,
  now = new Date(),
): string {
  if (!event.organizer || !event.uid) throw new Error("This invite has no organizer to answer.");
  const start = Date.parse(event.sort);
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Cumulus//Mail//EN",
    "METHOD:REPLY",
    "BEGIN:VEVENT",
    `UID:${event.uid.replace(/[\r\n]/g, "")}`,
    `DTSTAMP:${icsStamp(now)}`,
    ...(Number.isFinite(start) ? [`DTSTART:${icsStamp(new Date(start))}`] : []),
    `SUMMARY:${icsText(event.title)}`,
    `ORGANIZER:mailto:${event.organizer}`,
    `ATTENDEE;PARTSTAT=${partstat};CN="${attendee.name.replace(/["\r\n]/g, "")}":mailto:${attendee.email}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ]
    .map(foldIcs)
    .join("\r\n");
}

/** Read an iTIP REPLY: who answered which event, and how. */
export function parseReply(text: string): { uid: string; attendee: string; partstat: PartStat } | null {
  if (!/BEGIN:VCALENDAR/i.test(text)) return null;
  const all = unfold(text);
  if (field(all, "METHOD").toUpperCase() !== "REPLY") return null;
  const lines = eventLines(all);
  const line = lines.find((item) => /^ATTENDEE[;:]/i.test(item)) ?? "";
  const partstat = /;PARTSTAT=([A-Z-]+)/i.exec(line)?.[1]?.toUpperCase();
  if (partstat !== "ACCEPTED" && partstat !== "TENTATIVE" && partstat !== "DECLINED") return null;
  const uid = field(lines, "UID");
  const attendee = field(lines, "ATTENDEE").toLowerCase();
  if (!uid || !attendee.includes("@")) return null;
  return { uid, attendee, partstat };
}
