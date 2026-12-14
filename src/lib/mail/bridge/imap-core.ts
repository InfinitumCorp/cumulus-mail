/** IMAP4rev1 subset for the local bridge. Loopback only. Reads the mailbox the token can see. */
import { sliceOctets, wellFormed } from "./wire.ts";

export type BridgeFolder = { name: string; messages: BridgeMail[]; uidvalidity?: number; uidnext?: number };
export type BridgeMail = { uid: number; subject: string; from: string; to: string; cc?: string; body: string; seen: boolean; bytes: number; at?: string };

/**
 * `failures` counts wrong passwords on this connection; `closed` tells the socket owner to hang up. `idle` is
 * set from IDLE until the client's next line, and is a new object for every IDLE.
 */
export type ImapSession = { authed: boolean; folder: string | null; failures?: number; closed?: boolean; idle?: { tag: string }; starttls?: "required" | "begin" };
// starttls: "required" until the client asks for TLS, "begin" while the socket side switches over, then unset.

/** Wrong passwords allowed on one connection before the bridge hangs up. */
export const MAX_LOGIN_FAILURES = 3;

export function assertLoopback(host: string): void {
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new Error("The bridge listens on 127.0.0.1 only");
  }
}

export function parseImap(line: string): { tag: string; command: string; rest: string } | null {
  // RFC 3501 tag: printable ASCII except ( ) { % * " \\ and +. `openssl s_client -starttls imap` sends ".".
  const match = /^((?:(?![(){%*"\\+])[!-~]){1,20})\s+([A-Za-z]+)\s*(.*)$/.exec(line.trim());
  if (!match) return null;
  return { tag: match[1]!, command: match[2]!.toUpperCase(), rest: match[3] ?? "" };
}

function quote(value: string): string {
  return `"${value.replace(/[\r\n"\\]/g, " ")}"`;
}

/**
 * The first argument of a command line and what follows it: a quoted string (RFC 3501 §9: only `\"` and `\\`
 * are escapes) or a bare word. Null for nothing, an unterminated or badly escaped string, a `{n}` marker (the
 * socket side replaces a literal with a quoted string before the line gets here), or a quoted string that runs
 * into the next argument. With `inList`, a `)` may also follow the closing quote.
 */
function takeArgument(text: string, inList = false): { value: string; rest: string } | null {
  const input = text.trimStart();
  if (input === "" || input.startsWith("{")) return null;
  if (!input.startsWith('"')) {
    const word = /^\S+/.exec(input)![0];
    return { value: word, rest: input.slice(word.length).trim() };
  }
  let value = "";
  for (let i = 1; i < input.length; i += 1) {
    let char = input[i]!;
    if (char === '"') {
      const after = input.slice(i + 1);
      return after === "" || /^\s/.test(after) || (inList && after.startsWith(")")) ? { value, rest: after.trim() } : null;
    }
    if (char === "\\") {
      char = input[++i] ?? "";
      if (char !== '"' && char !== "\\") return null;
    }
    value += char;
  }
  return null;
}

/** The mailbox a SELECT, EXAMINE or STATUS names, and what follows it (the STATUS item list). */
export function mailboxArgument(rest: string): { name: string; rest: string } | null {
  const argument = takeArgument(rest);
  return argument ? { name: argument.value, rest: argument.rest } : null;
}

/** RFC 6154 attributes, so a mail client files sent, deleted and archived mail where the app does. */
const SPECIAL_USE = new Map([
  ["Sent", "\\Sent"],
  ["Drafts", "\\Drafts"],
  ["Archive", "\\Archive"],
  ["Trash", "\\Trash"],
]);

/**
 * Whether a mailbox name matches a LIST pattern (RFC 3501 §6.3.8): `*` is any run of characters, `%` the same
 * but not across the "/" delimiter. Case is ignored, as SELECT ignores it. One pass over the pattern, so a
 * pattern full of wildcards cannot make matching backtrack.
 */
function matchesPattern(name: string, pattern: string): boolean {
  const text = name.toLowerCase();
  // reached[i]: the pattern read so far can match the first i characters of the name.
  let reached = Array.from({ length: text.length + 1 }, (_, i) => i === 0);
  for (const char of pattern.toLowerCase()) {
    const next = reached.map(() => false);
    for (let i = 0; i <= text.length; i += 1) {
      if (char === "*" || char === "%") next[i] = reached[i]! || (i > 0 && next[i - 1]! && (char === "*" || text[i - 1] !== "/"));
      else next[i] = i > 0 && reached[i - 1]! && text[i - 1] === char;
    }
    if (!next.includes(true)) return false;
    reached = next;
  }
  return reached[text.length]!;
}

/** LIST and LSUB: `reference pattern`. Every folder counts as subscribed, so LSUB names the same ones. */
function listResponse(tag: string, command: "LIST" | "LSUB", args: string, folders: BridgeFolder[]): string[] {
  const reference = takeArgument(args);
  const pattern = reference ? takeArgument(reference.rest) : null;
  if (!reference || !pattern || pattern.rest !== "") return [`${tag} BAD invalid ${command} arguments`];
  // An empty pattern asks only for the hierarchy delimiter and the root name.
  if (pattern.value === "") return [`* ${command} (\\Noselect) "/" ""`, `${tag} OK ${command}`];
  const wanted = reference.value + pattern.value;
  const lines = folders
    .filter((folder) => matchesPattern(folder.name, wanted))
    .map((folder) => {
      const attribute = command === "LIST" ? (SPECIAL_USE.get(folder.name) ?? "") : "";
      return `* ${command} (${attribute}) "/" ${quote(folder.name)}`;
    });
  return [...lines, `${tag} OK ${command}`];
}

const STATUS_ITEMS = ["MESSAGES", "RECENT", "UIDNEXT", "UIDVALIDITY", "UNSEEN"];

/** The STATUS item list `(MESSAGES UNSEEN ...)`, upper-cased, or null when it is malformed or has an unknown item. */
function statusItems(spec: string): string[] | null {
  const list = /^\(([^()]{1,200})\)$/.exec(spec);
  if (!list) return null;
  const items = [...new Set(list[1]!.trim().toUpperCase().split(/\s+/))];
  return items.every((item) => STATUS_ITEMS.includes(item)) ? items : null;
}

/** The UID the folder's next message will get, never at or below one already listed. */
function uidNext(folder: BridgeFolder): number {
  return folder.messages.reduce((next, mail) => Math.max(next, mail.uid + 1), folder.uidnext || 1);
}

/** Constant-time comparison of the offered password, whatever its length. */
function sameSecret(offered: string, expected: string): boolean {
  const a = new TextEncoder().encode(offered);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0 && expected.length > 0;
}

/** An RFC 3501 sequence set as inclusive [low, high] ranges (`*` is `max`). Anything malformed matches nothing. */
function sequenceSet(set: string, max: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const item of set.split(",").slice(0, 100)) {
    const match = /^(\d{1,10}|\*)(?::(\d{1,10}|\*))?$/.exec(item);
    if (!match) return [];
    const a = match[1] === "*" ? max : Number(match[1]);
    const b = match[2] === undefined ? a : match[2] === "*" ? max : Number(match[2]);
    if (a < 1 || b < 1) return [];
    ranges.push([Math.min(a, b), Math.max(a, b)]);
  }
  return ranges;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** The app's message time (`MailMessage.at`): ISO 8601 with a time zone, so it never depends on the host's zone. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * The message time in UTC, or null when it is absent or unusable. Only years 1970-9999: IMAP dates have
 * exactly four year digits.
 */
function messageTime(mail: BridgeMail): { weekday: string; day: string; month: string; year: number; clock: string } | null {
  if (!mail.at || !ISO_TIME.test(mail.at)) return null;
  const date = new Date(mail.at);
  const year = date.getUTCFullYear();
  if (!(year >= 1970 && year <= 9999)) return null;
  return {
    weekday: WEEKDAYS[date.getUTCDay()]!,
    day: String(date.getUTCDate()).padStart(2, "0"),
    month: MONTHS[date.getUTCMonth()]!,
    year,
    clock: date.toISOString().slice(11, 19),
  };
}

/** The RFC 5322 Date value ("Sun, 13 Dec 2026 13:30:00 +0000"), or "" without a usable time. */
function dateHeader(mail: BridgeMail): string {
  const time = messageTime(mail);
  return time ? `${time.weekday}, ${time.day} ${time.month} ${time.year} ${time.clock} +0000` : "";
}

/** The IMAP INTERNALDATE date-time. A message without a usable time gets the epoch, as clients require a value. */
function internalDate(mail: BridgeMail): string {
  const time = messageTime(mail);
  return time ? `${time.day}-${time.month}-${time.year} ${time.clock} +0000` : "01-Jan-1970 00:00:00 +0000";
}

/**
 * The MIME fields of the one part served. Without them a client reads the message as US-ASCII (RFC 2045 §5.2)
 * and garbles any other text.
 */
const MIME_FIELDS: Array<[string, string]> = [
  ["MIME-Version", "1.0"],
  ["Content-Type", "text/plain; charset=UTF-8"],
  ["Content-Transfer-Encoding", "8bit"],
];

/** The message's header fields, each on one line. */
function headerFields(mail: BridgeMail): Array<[string, string]> {
  // A header field cannot carry a line break: a decoded encoded-word ("=?utf-8?b?...?=") holding CRLF
  // would otherwise add a forged header (a second From:) to the message the mail client shows.
  const field = (value: string) => wellFormed(value.replace(/[\r\n]+/g, " "));
  const date = dateHeader(mail);
  return [
    ...(date ? [["Date", date] as [string, string]] : []),
    ["From", field(mail.from)],
    ["To", field(mail.to)],
    ...(mail.cc ? [["Cc", field(mail.cc)] as [string, string]] : []),
    ["Subject", field(mail.subject)],
    ...MIME_FIELDS,
  ];
}

/** RFC 2047 encoded-words for `text`, each holding at most `maxOctets` of it; a UTF-8 sequence is never split. */
function encodedWords(text: string, maxOctets: number): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const char of text) {
    if (chunk && octetsOf(chunk + char) > maxOctets) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) chunks.push(chunk);
  return chunks.map((word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`);
}

/** Non-ASCII text, or ASCII that a client would decode as an encoded-word and so show as something else. */
const needsEncoding = (text: string) => /[^\t\x20-\x7e]/.test(text) || text.includes("=?");

/** Encoded-words for a header field, one per line, short enough for the 76-character limit (RFC 2047 §2). */
const foldedWords = (text: string) => encodedWords(text, 39).join("\r\n ");

/**
 * An address field as sent: only display names may become encoded-words (RFC 2047 §5), never an address,
 * which would no longer be one a reply could go to.
 */
function encodeAddresses(value: string): string {
  if (!needsEncoding(value)) return value;
  return splitAddresses(value)
    .map((part) => {
      const angled = /^(.*?)<([^<>]*)>\s*$/.exec(part);
      if (angled) {
        if (!needsEncoding(angled[1]!)) return part;
        return `${foldedWords(displayName(angled[1]!))}\r\n <${angled[2]!}>`;
      }
      return part.includes("@") || !needsEncoding(part) ? part : foldedWords(displayName(part));
    })
    .join(",\r\n ");
}

/** A header field value as it goes on the wire (RFC 5322 is ASCII; other text travels as RFC 2047). */
function wireValue(name: string, value: string): string {
  if (name === "From" || name === "To" || name === "Cc") return encodeAddresses(value);
  return name === "Subject" && needsEncoding(value) ? foldedWords(value) : value;
}

/** The header as served: BODY[], BODY[HEADER...] and the sizes use this form. */
function headerBlock(fields: Array<[string, string]>): string {
  return `${fields.map(([name, value]) => `${name}: ${wireValue(name, value)}\r\n`).join("")}\r\n`;
}

function bodyText(mail: BridgeMail): string {
  return wellFormed(mail.body.replace(/\r?\n/g, "\r\n"));
}

function fullMessage(mail: BridgeMail): string {
  return `${headerBlock(headerFields(mail))}${bodyText(mail)}`;
}

/** The message with its header text not encoded: what SEARCH TEXT looks through. */
function searchableMessage(mail: BridgeMail): string {
  return `${headerFields(mail).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n${bodyText(mail)}`;
}

/** An IMAP literal {n} counts octets, not UTF-16 units: non-ASCII text would otherwise desync the client. */
function octetsOf(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** One requested FETCH data item (RFC 3501 §6.4.5), normalised. */
type FetchItem =
  | { kind: "UID" | "FLAGS" | "RFC822.SIZE" | "INTERNALDATE" }
  | { kind: "atom"; name: string; render: (mail: BridgeMail) => string }
  | { kind: "literal"; name: string; render: (mail: BridgeMail) => string; partial?: { start: number; length: number } };

/** Partial items one FETCH may hold: each distinct one can repeat the whole message. */
const MAX_PARTIALS = 10;

/**
 * An IMAP nstring for a parenthesised structure (ENVELOPE). Empty is NIL. IMAP4rev1 quoted strings are 7-bit
 * and cannot hold CR/LF, so line breaks become spaces and non-ASCII text is sent as RFC 2047 encoded-words
 * (what a raw header would carry anyway). Quotes and backslashes are escaped, so a value cannot close the
 * string early and inject structure.
 */
export function imapNString(value: string | null | undefined): string {
  const text = (value ?? "").replace(/[\r\n]+/g, " ");
  if (text === "") return "NIL";
  if (/^[\x20-\x7e]*$/.test(text)) return `"${text.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  return quotedWords(text);
}

const quotedWords = (text: string) => `"${encodedWords(text, 45).join(" ")}"`;

/** imapNString for text a client decodes (subject, display name), never for the parts of an address. */
function imapText(value: string): string {
  return value.includes("=?") ? quotedWords(value.replace(/[\r\n]+/g, " ")) : imapNString(value);
}

/** A display name without its surrounding quotes and backslash escapes. */
function displayName(text: string): string {
  return text.trim().replace(/^"(.*)"$/, "$1").replace(/\\(.)/g, "$1");
}

/** Split an address header on commas that are outside quotes and angle brackets. */
function splitAddresses(header: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let angle = false;
  let escaped = false;
  for (const char of header) {
    if (escaped) escaped = false;
    else if (char === "\\" && quoted) escaped = true;
    else if (char === '"') quoted = !quoted;
    else if (char === "<" && !quoted) angle = true;
    else if (char === ">" && !quoted) angle = false;
    if (char === "," && !quoted && !angle) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** An ENVELOPE address list: ((name adl mailbox host) ...) or NIL when the header is empty. */
export function envelopeAddresses(header: string): string {
  const list = splitAddresses(header.replace(/[\r\n]+/g, " ")).slice(0, 100).map((part) => {
    const angled = /^(.*?)<([^<>]*)>\s*$/.exec(part);
    const name = angled ? displayName(angled[1]!) : "";
    const address = (angled ? angled[2]! : part).trim();
    const at = address.lastIndexOf("@");
    const mailbox = at > 0 ? address.slice(0, at) : address;
    const host = at > 0 ? address.slice(at + 1) : "";
    return `(${imapText(name)} NIL ${imapNString(mailbox)} ${imapNString(host)})`;
  });
  return list.length === 0 ? "NIL" : `(${list.join("")})`;
}

/**
 * RFC 3501 §7.4.2 ENVELOPE: date, subject, from, sender, reply-to, to, cc, bcc, in-reply-to, message-id.
 * The bridge mail model has no Bcc or Message-ID, so those are NIL; sender and reply-to default to
 * from, as the RFC asks of servers when the headers are absent.
 */
export function envelope(mail: BridgeMail): string {
  const from = envelopeAddresses(mail.from);
  return `(${imapNString(dateHeader(mail))} ${imapText(mail.subject)} ${from} ${from} ${from} ${envelopeAddresses(mail.to)} ${envelopeAddresses(mail.cc ?? "")} NIL NIL NIL)`;
}

/**
 * BODY / BODYSTRUCTURE for the single-part text body this bridge serves (RFC 3501 §7.4.2): type, subtype,
 * parameters, id, description, encoding, octets, lines. BODYSTRUCTURE adds the extension fields (md5,
 * disposition, language, location), all NIL.
 */
function bodyStructure(mail: BridgeMail, extended: boolean): string {
  const text = bodyText(mail);
  const lines = text === "" ? 0 : text.split("\r\n").length;
  const base = `"TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${octetsOf(text)} ${lines}`;
  return `(${base}${extended ? " NIL NIL NIL NIL" : ""})`;
}

const ENVELOPE_ITEM: FetchItem = { kind: "atom", name: "ENVELOPE", render: envelope };
const BODY_ITEM: FetchItem = { kind: "atom", name: "BODY", render: (mail) => bodyStructure(mail, false) };

const HEADER_NAME = /^[A-Za-z0-9-]{1,76}$/;

/** A BODY[section] / BODY.PEEK[section] item, or null when the section is not one this bridge serves. */
function bodySection(section: string): FetchItem | null {
  const upper = section.toUpperCase();
  if (upper === "") return { kind: "literal", name: "BODY[]", render: fullMessage };
  if (upper === "HEADER") return { kind: "literal", name: "BODY[HEADER]", render: (mail) => headerBlock(headerFields(mail)) };
  if (upper === "TEXT") return { kind: "literal", name: "BODY[TEXT]", render: bodyText };
  // A message that is not multipart has exactly one part, 1, which is its text (RFC 3501 §6.4.5). Clients
  // that read BODYSTRUCTURE ask for the text by that number.
  if (upper === "1") return { kind: "literal", name: "BODY[1]", render: bodyText };
  if (upper === "1.MIME") return { kind: "literal", name: "BODY[1.MIME]", render: () => headerBlock(MIME_FIELDS) };
  const fields = /^HEADER\.FIELDS(\.NOT)?\s+\(([^()]*)\)$/i.exec(section);
  if (!fields) return null;
  // A field name is an astring (RFC 3501 §9), so a client may quote it.
  const names = fields[2]!
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((name) => /^"(.*)"$/.exec(name)?.[1] ?? name);
  // The names are echoed back in the response: only plain header names, so nothing can break out of it.
  if (names.length === 0 || names.length > 50 || !names.every((name) => HEADER_NAME.test(name))) return null;
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const not = Boolean(fields[1]);
  const label = `BODY[HEADER.FIELDS${not ? ".NOT" : ""} (${names.map((name) => name.toUpperCase()).join(" ")})]`;
  return {
    kind: "literal",
    name: label,
    render: (mail) => headerBlock(headerFields(mail).filter(([name]) => wanted.has(name.toLowerCase()) !== not)),
  };
}

/**
 * The FETCH item list: one item or a parenthesised list, plus the FAST macro. Returns null when any item is
 * unknown or malformed, so the client gets BAD instead of a response that silently lacks what it asked for.
 * A partial fetch (`BODY[]<0.1024>`: first octet and count) is accepted on `BODY[...]` and `BODY.PEEK[...]`,
 * at most MAX_PARTIALS of them.
 */
export function parseFetchItems(spec: string): FetchItem[] | null {
  let text = spec.trim();
  if (text.startsWith("(")) {
    if (!text.endsWith(")")) return null;
    text = text.slice(1, -1).trim();
  }
  if (text === "" || text.length > 1000) return null;
  const items: FetchItem[] = [];
  const token = /\s*(BODY(?:\.PEEK)?\[([^\]]*)\](<[^>]*>)?|[A-Za-z0-9.]+)/iy;
  let match: RegExpExecArray | null;
  let consumed = 0;
  let partials = 0;
  while (consumed < text.length && (match = token.exec(text))) {
    consumed = token.lastIndex;
    const word = match[1]!.toUpperCase();
    if (match[2] !== undefined) {
      const item = bodySection(match[2]);
      if (item?.kind !== "literal") return null;
      if (match[3] === undefined) items.push(item);
      else {
        const range = /^<(\d{1,10})\.([1-9]\d{0,9})>$/.exec(match[3]);
        if (!range || ++partials > MAX_PARTIALS) return null;
        items.push({ ...item, partial: { start: Number(range[1]), length: Number(range[2]) } });
      }
    } else if (word === "UID" || word === "FLAGS" || word === "RFC822.SIZE" || word === "INTERNALDATE") {
      items.push({ kind: word });
    } else if (word === "FAST") {
      items.push({ kind: "FLAGS" }, { kind: "INTERNALDATE" }, { kind: "RFC822.SIZE" });
    } else if (word === "ALL" || word === "FULL") {
      items.push({ kind: "FLAGS" }, { kind: "INTERNALDATE" }, { kind: "RFC822.SIZE" }, ENVELOPE_ITEM);
      if (word === "FULL") items.push(BODY_ITEM);
    } else if (word === "ENVELOPE") {
      items.push(ENVELOPE_ITEM);
    } else if (word === "BODY") {
      items.push(BODY_ITEM);
    } else if (word === "BODYSTRUCTURE") {
      items.push({ kind: "atom", name: "BODYSTRUCTURE", render: (mail) => bodyStructure(mail, true) });
    } else if (word === "RFC822") {
      items.push({ kind: "literal", name: "RFC822", render: fullMessage });
    } else if (word === "RFC822.HEADER") {
      items.push({ kind: "literal", name: "RFC822.HEADER", render: (mail) => headerBlock(headerFields(mail)) });
    } else if (word === "RFC822.TEXT") {
      items.push({ kind: "literal", name: "RFC822.TEXT", render: bodyText });
    } else {
      return null;
    }
  }
  if (consumed !== text.length || items.length === 0) return null;
  return items;
}

/**
 * One `* n FETCH (...)` response holding the requested items. UID always comes first (RFC 3501 requires it
 * for UID FETCH, and it is harmless otherwise). Each literal's text continues on the line after its {n}; the
 * response continues right after the literal's last octet, so the closing parenthesis sits on that same line.
 */
function fetchResponse(mail: BridgeMail, index: number, items: FetchItem[]): string[] {
  const lines: string[] = [];
  let current = `* ${index + 1} FETCH (UID ${mail.uid}`;
  const done = new Set<string>(["UID"]);
  for (const item of items) {
    const name = item.kind === "literal" || item.kind === "atom" ? item.name : item.kind;
    // Two ranges of one section are two different items.
    const key = item.kind === "literal" && item.partial ? `${name}<${item.partial.start}.${item.partial.length}>` : name;
    if (done.has(key)) continue;
    done.add(key);
    if (item.kind === "FLAGS") current += ` FLAGS (${mail.seen ? "\\Seen" : ""})`;
    else if (item.kind === "RFC822.SIZE") current += ` RFC822.SIZE ${octetsOf(fullMessage(mail))}`;
    else if (item.kind === "INTERNALDATE") current += ` INTERNALDATE "${internalDate(mail)}"`;
    else if (item.kind === "atom") current += ` ${item.name} ${item.render(mail)}`;
    else if (item.kind === "literal") {
      const whole = item.render(mail);
      // The reply names only the first octet; its {n} says how much there is (RFC 3501 §7.4.2).
      const part = item.partial ? sliceOctets(whole, item.partial.start, item.partial.length) : null;
      const origin = item.partial ? `<${item.partial.start}>` : "";
      lines.push(`${current} ${item.name}${origin} {${part ? part.octets : octetsOf(whole)}}`);
      current = part ? part.text : whole;
    }
  }
  lines.push(`${current})`);
  return lines;
}

const SET_ITEM = "(?:\\d{1,10}|\\*)(?::(?:\\d{1,10}|\\*))?";
const SEQUENCE_SET = new RegExp(`^${SET_ITEM}(?:,${SET_ITEM}){0,99}$`);
/** Flag keys for flags this read-only bridge never sets: no message has them, so every message lacks them. */
const NEVER_SET = ["ANSWERED", "DELETED", "DRAFT", "FLAGGED", "RECENT", "NEW"];
const ALWAYS_TRUE = ["ALL", "OLD", "UNANSWERED", "UNDELETED", "UNDRAFT", "UNFLAGGED"];
const MAX_SEARCH_WORDS = 50;

type SearchTest = (mail: BridgeMail, seq: number) => boolean;

/** A SEARCH date (`5-Feb-2026`) as `2026-02-05`, or null. */
function searchDay(value: string): string | null {
  const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(value);
  if (!match) return null;
  const month = MONTHS.findIndex((name) => name.toLowerCase() === match[2]!.toLowerCase()) + 1;
  return month > 0 ? `${match[3]}-${String(month).padStart(2, "0")}-${match[1]!.padStart(2, "0")}` : null;
}

/** The UTC day of the message's INTERNALDATE (the epoch without a usable time, as FETCH reports it). */
function internalDay(mail: BridgeMail): string {
  return messageTime(mail) ? new Date(mail.at!).toISOString().slice(0, 10) : "1970-01-01";
}

/** One word of the SEARCH criteria. `paren` marks an unquoted `(` or `)`: a quoted one is just text. */
type SearchWord = { value: string; paren: boolean };

/** The criteria split into words and parentheses, or null when a word is malformed or there are too many. */
function searchWords(criteria: string): SearchWord[] | null {
  const words: SearchWord[] = [];
  for (let text = criteria.trim(); text !== ""; ) {
    if (words.length >= MAX_SEARCH_WORDS) return null;
    if (text.startsWith("(") || text.startsWith(")")) {
      words.push({ value: text[0]!, paren: true });
      text = text.slice(1).trim();
    } else if (text.startsWith('"')) {
      const quoted = takeArgument(text, true);
      if (!quoted) return null;
      words.push({ value: quoted.value, paren: false });
      text = quoted.rest;
    } else {
      // An atom cannot hold a parenthesis (RFC 3501 §9), so one ends the word.
      const word = /^[^\s()]+/.exec(text)![0];
      if (word.startsWith("{")) return null;
      words.push({ value: word, paren: false });
      text = text.slice(word.length).trim();
    }
  }
  return words;
}

/**
 * The SEARCH criteria (RFC 3501 §6.4.4) as tests that must all pass: flag keys, sequence sets, UID, FROM, TO,
 * CC, BCC, SUBJECT, BODY, TEXT, HEADER, LARGER, SMALLER, KEYWORD, UNKEYWORD, SINCE, BEFORE, ON, their SENT
 * forms, NOT, OR and parenthesised lists: every key of RFC 3501. Null for anything else, so the client gets
 * BAD instead of a wrong answer. Text matching is a case-insensitive substring match. The word
 * limit also bounds how deep NOT, OR and lists can nest.
 */
function searchTests(criteria: string, maxUid: number, count: number): SearchTest[] | null {
  const words = searchWords(criteria);
  if (!words) return null;
  let at = 0;
  const inSet = (set: string, max: number) => {
    const ranges = sequenceSet(set, max);
    return (value: number) => ranges.some(([low, high]) => value >= low && value <= high);
  };
  const next = (): SearchTest | null => {
    const token = words[at++];
    if (token === undefined) return null;
    if (token.paren) {
      if (token.value !== "(") return null;
      const group: SearchTest[] = [];
      while (!(words[at]?.paren && words[at]!.value === ")")) {
        const test = next();
        if (!test) return null;
        group.push(test);
      }
      at += 1;
      return group.length > 0 ? (mail, seq) => group.every((test) => test(mail, seq)) : null;
    }
    const word = token.value;
    const key = word.toUpperCase();
    if (ALWAYS_TRUE.includes(key)) return () => true;
    if (NEVER_SET.includes(key)) return () => false;
    if (key === "SEEN") return (mail) => mail.seen;
    if (key === "UNSEEN") return (mail) => !mail.seen;
    if (key === "NOT") {
      const inner = next();
      return inner ? (mail, seq) => !inner(mail, seq) : null;
    }
    if (key === "OR") {
      const left = next();
      const right = left ? next() : null;
      return left && right ? (mail, seq) => left(mail, seq) || right(mail, seq) : null;
    }
    if (SEQUENCE_SET.test(word)) {
      const has = inSet(word, count);
      return (_mail, seq) => has(seq);
    }
    const operand = words[at++];
    if (operand === undefined || operand.paren) return null;
    const value = operand.value;
    if (key === "UID") {
      if (!SEQUENCE_SET.test(value)) return null;
      const has = inSet(value, maxUid);
      return (mail) => has(mail.uid);
    }
    const date = /^(SENT)?(SINCE|BEFORE|ON)$/.exec(key);
    if (date) {
      const day = searchDay(value);
      if (!day) return null;
      // The SENT forms ask about the Date: header, which a message without a usable time does not have.
      const sent = date[1] !== undefined;
      return (mail) => {
        if (sent && !messageTime(mail)) return false;
        const own = internalDay(mail);
        return date[2] === "SINCE" ? own >= day : date[2] === "BEFORE" ? own < day : own === day;
      };
    }
    if (key === "LARGER" || key === "SMALLER") {
      if (!/^\d{1,10}$/.test(value)) return null;
      const limit = Number(value);
      return key === "LARGER" ? (mail) => octetsOf(fullMessage(mail)) > limit : (mail) => octetsOf(fullMessage(mail)) < limit;
    }
    // This read-only bridge sets no keywords.
    if (key === "KEYWORD") return () => false;
    if (key === "UNKEYWORD") return () => true;
    let needle = value.toLowerCase();
    const holds = (text: string) => text.toLowerCase().includes(needle);
    if (key === "HEADER") {
      // HEADER <field-name> <string>: an empty string matches every message that has the field.
      const text = words[at++];
      if (text === undefined || text.paren) return null;
      const name = needle;
      needle = text.value.toLowerCase();
      return (mail) => headerFields(mail).some(([field, content]) => field.toLowerCase() === name && holds(content));
    }
    if (key === "FROM") return (mail) => holds(mail.from);
    if (key === "TO") return (mail) => holds(mail.to);
    if (key === "CC") return (mail) => (mail.cc ? holds(mail.cc) : false);
    // The messages served here carry no Bcc: header.
    if (key === "BCC") return () => false;
    if (key === "SUBJECT") return (mail) => holds(mail.subject);
    if (key === "BODY") return (mail) => holds(mail.body);
    if (key === "TEXT") return (mail) => holds(searchableMessage(mail));
    return null;
  };
  const tests: SearchTest[] = [];
  while (at < words.length) {
    const test = next();
    if (!test) return null;
    tests.push(test);
  }
  return tests.length > 0 ? tests : null;
}

/** SEARCH and UID SEARCH: matching sequence numbers, or UIDs for the latter. */
function searchResponse(tag: string, messages: BridgeMail[], args: string, byUid: boolean): string[] {
  let criteria = args.trim();
  const charset = /^CHARSET\s+(\S+)\s*/i.exec(criteria);
  if (charset) {
    if (!/^"?(?:US-ASCII|UTF-8)"?$/i.test(charset[1]!)) return [`${tag} NO [BADCHARSET (US-ASCII UTF-8)] SEARCH`];
    criteria = criteria.slice(charset[0].length);
  }
  const maxUid = messages.reduce((top, item) => Math.max(top, item.uid), 0);
  const tests = searchTests(criteria, maxUid, messages.length);
  if (!tests) return [`${tag} BAD invalid SEARCH arguments`];
  let hits = "";
  messages.forEach((mail, index) => {
    if (tests.every((test) => test(mail, index + 1))) hits += ` ${byUid ? mail.uid : index + 1}`;
  });
  return [`* SEARCH${hits}`, `${tag} OK SEARCH`];
}

/**
 * The untagged responses that take a client from `before` to `after`, two copies of one folder in UID order:
 * EXPUNGE (highest sequence number first, so the lower ones stay valid), changed FLAGS, then EXISTS. Null when
 * no responses can say it: the folder was renumbered, or a message appeared below one the client already has.
 */
export function folderUpdates(before: BridgeFolder, after: BridgeFolder): string[] | null {
  if (before.uidvalidity !== after.uidvalidity) return null;
  const remaining = new Set(after.messages.map((mail) => mail.uid));
  const lines: string[] = [];
  for (let i = before.messages.length - 1; i >= 0; i -= 1) {
    if (!remaining.has(before.messages[i]!.uid)) lines.push(`* ${i + 1} EXPUNGE`);
  }
  const kept = before.messages.filter((mail) => remaining.has(mail.uid));
  // Both are in UID order, so the messages the client has must be the first ones of the new copy.
  if (kept.some((mail, i) => after.messages[i]!.uid !== mail.uid)) return null;
  kept.forEach((mail, i) => {
    const now = after.messages[i]!;
    if (now.seen !== mail.seen) lines.push(`* ${i + 1} FETCH (UID ${now.uid} FLAGS (${now.seen ? "\\Seen" : ""}))`);
  });
  if (after.messages.length > kept.length) lines.push(`* ${after.messages.length} EXISTS`);
  return lines;
}

/**
 * One client line in, zero or more server lines out.
 * LOGIN checks the local bridge password. It is not the Cumulus ID password and not the mailbox key.
 */
export function imapStep(
  session: ImapSession,
  line: string,
  password: string,
  folders: BridgeFolder[],
): string[] {
  // Nothing is answered after LOGOUT or a hang-up, not even to lines already sent behind it.
  if (session.closed) return [];
  if (session.idle) {
    // RFC 2177: the only thing a client may send while idling is DONE.
    const { tag } = session.idle;
    session.idle = undefined;
    return [line.trim().toUpperCase() === "DONE" ? `${tag} OK IDLE` : `${tag} BAD expected DONE`];
  }
  const parsed = parseImap(line);
  if (!parsed) return ["* BAD command"];
  const { tag, command, rest } = parsed;
  if (command === "CAPABILITY") {
    const tls = session.starttls ? " STARTTLS LOGINDISABLED" : "";
    return [`* CAPABILITY IMAP4rev1 IDLE UNSELECT SPECIAL-USE${tls}`, `${tag} OK CAPABILITY`];
  }
  if (command === "STARTTLS") {
    if (session.starttls !== "required" || session.authed || rest !== "") return [`${tag} BAD STARTTLS not available`];
    session.starttls = "begin";
    return [`${tag} OK begin TLS negotiation now`];
  }
  if (command === "NOOP") return [`${tag} OK NOOP`];
  if (command === "LOGOUT") {
    session.closed = true;
    return ["* BYE", `${tag} OK LOGOUT`];
  }
  if (command === "LOGIN") {
    // RFC 3501 §6.2.3: the password is not even looked at on a connection that still has to be encrypted.
    if (session.starttls) return [`${tag} NO [PRIVACYREQUIRED] STARTTLS first`];
    const user = takeArgument(rest);
    const offered = user ? takeArgument(user.rest) : null;
    if (!offered || offered.rest !== "") return [`${tag} BAD invalid LOGIN arguments`];
    if (!sameSecret(offered.value, password)) {
      session.failures = (session.failures ?? 0) + 1;
      if (session.failures < MAX_LOGIN_FAILURES) return [`${tag} NO LOGIN`];
      session.closed = true;
      return [`${tag} NO LOGIN`, "* BYE too many failed logins"];
    }
    session.authed = true;
    return [`${tag} OK LOGIN`];
  }
  // RFC 3501 §6.2.2: a mechanism that is not offered gets NO. None is offered, so the client uses LOGIN.
  if (command === "AUTHENTICATE") return [`${tag} NO [CANNOT] use LOGIN`];
  if (!session.authed) return [`${tag} NO login required`];
  if (command === "IDLE") {
    if (rest !== "") return [`${tag} BAD invalid IDLE arguments`];
    session.idle = { tag };
    return ["+ idling"];
  }
  if (command === "LIST" || command === "LSUB") return listResponse(tag, command, rest, folders);
  if (command === "SUBSCRIBE" || command === "UNSUBSCRIBE") {
    // Every folder is always subscribed (see LSUB): subscribing to one changes nothing, unsubscribing cannot be kept.
    const target = mailboxArgument(rest);
    if (!target || target.rest !== "") return [`${tag} BAD invalid ${command} arguments`];
    if (!folders.some((item) => item.name.toLowerCase() === target.name.toLowerCase())) return [`${tag} NO no such mailbox`];
    return [command === "SUBSCRIBE" ? `${tag} OK SUBSCRIBE` : `${tag} NO [CANNOT] every folder stays subscribed`];
  }
  if (command === "SELECT" || command === "EXAMINE" || command === "STATUS") {
    const target = mailboxArgument(rest);
    const items = target && command === "STATUS" ? statusItems(target.rest) : null;
    if (!target || (command === "STATUS" ? !items : target.rest !== "")) return [`${tag} BAD invalid ${command} arguments`];
    const folder = folders.find((item) => item.name.toLowerCase() === target.name.toLowerCase());
    if (!folder) {
      // RFC 3501 §6.3.1: a SELECT or EXAMINE that fails leaves no mailbox selected.
      if (command !== "STATUS") session.folder = null;
      return [`${tag} NO no such mailbox`];
    }
    const validity = folder.uidvalidity || 1;
    if (items) {
      // STATUS asks about a mailbox without selecting it: the selected one stays as it is.
      const values: Record<string, number> = {
        MESSAGES: folder.messages.length,
        RECENT: 0,
        UIDNEXT: uidNext(folder),
        UIDVALIDITY: validity,
        UNSEEN: folder.messages.filter((mail) => !mail.seen).length,
      };
      const answer = items.map((item) => `${item} ${values[item]}`).join(" ");
      return [`* STATUS ${quote(folder.name)} (${answer})`, `${tag} OK STATUS`];
    }
    session.folder = folder.name;
    const unseen = folder.messages.findIndex((mail) => !mail.seen) + 1;
    return [
      `* ${folder.messages.length} EXISTS`,
      `* OK [UIDVALIDITY ${validity}]`,
      `* OK [UIDNEXT ${uidNext(folder)}]`,
      "* 0 RECENT",
      "* FLAGS (\\Seen)",
      // Without this a client takes every flag to be permanently changeable (RFC 3501 §7.1).
      "* OK [PERMANENTFLAGS ()] no flags can be changed",
      // The sequence number of the first unread message; left out when there is none.
      ...(unseen ? [`* OK [UNSEEN ${unseen}]`] : []),
      `${tag} OK [READ-ONLY] ${command}`,
    ];
  }
  const selected = folders.find((item) => item.name === session.folder);
  if (command === "UID") {
    // `UID FETCH 1:* (...)` arrives as command UID with rest "FETCH 1:* (...)". Only the sub-command decides
    // what happens: `UID SEARCH` or `UID STORE` must not be answered as a FETCH.
    const sub = /^([A-Za-z]+)/.exec(rest)?.[1]?.toUpperCase() ?? "";
    if (["STORE", "COPY", "MOVE", "EXPUNGE"].includes(sub)) return [`${tag} NO [CANNOT] read-only bridge`];
    if (sub === "SEARCH") {
      if (!selected) return [`${tag} BAD no mailbox selected`];
      return searchResponse(tag, selected.messages, rest.slice(sub.length), true);
    }
    if (sub !== "FETCH") return [`${tag} BAD unsupported UID command`];
  }
  if (command === "SEARCH" || command === "CHECK" || command === "CLOSE" || command === "UNSELECT") {
    if (!selected) return [`${tag} BAD no mailbox selected`];
    if (command === "SEARCH") return searchResponse(tag, selected.messages, rest, false);
    // Read-only: CLOSE expunges nothing (RFC 3501 §6.4.2), so it only deselects, like UNSELECT (RFC 3691).
    if (command !== "CHECK") session.folder = null;
    return [`${tag} OK ${command}`];
  }
  if (command === "FETCH" || command === "UID") {
    if (!selected) return [`${tag} BAD no mailbox selected`];
    // A plain FETCH names message sequence numbers (RFC 3501 §6.4.5), a UID FETCH names UIDs; either may be a
    // sequence set (RFC 3501 §9: n, a:b, a:*, comma lists), answered with one FETCH response per message.
    const args = /^(?:FETCH\s+)?(\S+)\s+(.+)$/i.exec(command === "UID" ? rest : `FETCH ${rest}`);
    const items = args ? parseFetchItems(args[2]!) : null;
    if (!args || !items) return [`${tag} BAD invalid FETCH arguments`];
    const max = command === "UID" ? selected.messages.reduce((top, item) => Math.max(top, item.uid), 0) : selected.messages.length;
    const ranges = sequenceSet(args[1]!, max);
    // An unknown UID or sequence number returns nothing, never another message.
    const lines: string[] = [];
    selected.messages.forEach((mail, index) => {
      const key = command === "UID" ? mail.uid : index + 1;
      if (ranges.some(([low, high]) => key >= low && key <= high)) lines.push(...fetchResponse(mail, index, items));
    });
    return [...lines, `${tag} OK FETCH`];
  }
  if (["STORE", "COPY", "MOVE", "APPEND", "EXPUNGE", "CREATE", "DELETE", "RENAME"].includes(command)) {
    return [`${tag} NO [CANNOT] read-only bridge`];
  }
  return [`${tag} BAD unsupported`];
}
