/**
 * FETCH data items (RFC 3501 §6.4.5) rendered from a message's octets. Read-only: BODY[] does not set
 * \Seen here (the bridge serves every folder read-only), so BODY and BODY.PEEK behave alike.
 */
import { ImapParseError, type ImapToken } from "./imap-parse.ts";
import { bodyStructure, envelope, parsePart, sectionOf, splitHeader } from "./imap-mime.ts";
import { internalDate } from "./imap-util.ts";

export type FetchItem =
  | { kind: "UID" | "FLAGS" | "INTERNALDATE" | "RFC822.SIZE" | "ENVELOPE" | "BODYSTRUCTURE" | "BODY" | "RFC822" | "RFC822.HEADER" | "RFC822.TEXT" }
  | { kind: "section"; section: string; partial?: { start: number; length: number } };

const MACROS: Record<string, string[]> = {
  ALL: ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE"],
  FAST: ["FLAGS", "INTERNALDATE", "RFC822.SIZE"],
  FULL: ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODY"],
};

const SIMPLE = new Set(["UID", "FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODYSTRUCTURE", "BODY", "RFC822", "RFC822.HEADER", "RFC822.TEXT"]);

export function parseFetchItems(token: ImapToken | undefined): FetchItem[] {
  if (token === undefined) throw new ImapParseError("missing fetch items");
  const names = Array.isArray(token) ? token : [token];
  const items: FetchItem[] = [];
  for (const raw of names) {
    if (typeof raw !== "string") throw new ImapParseError("bad fetch item");
    const upper = raw.toUpperCase();
    if (MACROS[upper]) {
      items.push(...MACROS[upper]!.map((kind) => ({ kind }) as FetchItem));
      continue;
    }
    if (SIMPLE.has(upper)) {
      items.push({ kind: upper } as FetchItem);
      continue;
    }
    const match = /^(?:BODY|BODY\.PEEK|BINARY|BINARY\.PEEK)\[([^\]]*)\](?:<(\d+)\.(\d+)>)?$/i.exec(raw);
    if (!match) throw new ImapParseError(`unsupported fetch item ${raw}`);
    items.push({
      kind: "section",
      section: match[1]!,
      partial: match[2] === undefined ? undefined : { start: Number(match[2]), length: Number(match[3]) },
    });
  }
  return items;
}

/** Whether rendering needs the message itself, not only the flags and date from the sync. */
export function needsBytes(items: FetchItem[]): boolean {
  return items.some((item) => !["UID", "FLAGS", "INTERNALDATE"].includes(item.kind));
}

const literal = (octets: string) => `{${octets.length}}\r\n${octets}`;

export function renderFetch(
  items: FetchItem[],
  message: { uid: number; flags: string[]; date?: string; bytes?: string },
  withUid: boolean,
): string {
  const parts: string[] = [];
  const has = (kind: string) => parts.some((part) => part.startsWith(`${kind} `));
  if (withUid) parts.push(`UID ${message.uid}`);
  const bytes = message.bytes ?? "";
  for (const item of items) {
    switch (item.kind) {
      case "UID":
        if (!has("UID")) parts.push(`UID ${message.uid}`);
        break;
      case "FLAGS":
        parts.push(`FLAGS (${message.flags.join(" ")})`);
        break;
      case "INTERNALDATE":
        parts.push(`INTERNALDATE "${internalDate(message.date)}"`);
        break;
      case "RFC822.SIZE":
        parts.push(`RFC822.SIZE ${bytes.length}`);
        break;
      case "ENVELOPE":
        parts.push(`ENVELOPE ${envelope(splitHeader(bytes).header)}`);
        break;
      case "BODYSTRUCTURE":
        parts.push(`BODYSTRUCTURE ${bodyStructure(parsePart(bytes), true)}`);
        break;
      case "BODY":
        parts.push(`BODY ${bodyStructure(parsePart(bytes), false)}`);
        break;
      case "RFC822":
        parts.push(`RFC822 ${literal(bytes)}`);
        break;
      case "RFC822.HEADER":
        parts.push(`RFC822.HEADER ${literal(splitHeader(bytes).header)}`);
        break;
      case "RFC822.TEXT":
        parts.push(`RFC822.TEXT ${literal(splitHeader(bytes).body)}`);
        break;
      case "section": {
        const content = sectionOf(bytes, item.section) ?? "";
        if (item.partial) {
          const slice = content.slice(item.partial.start, item.partial.start + item.partial.length);
          parts.push(`BODY[${item.section}]<${item.partial.start}> ${literal(slice)}`);
        } else {
          parts.push(`BODY[${item.section}] ${literal(content)}`);
        }
        break;
      }
    }
  }
  return `(${parts.join(" ")})`;
}
