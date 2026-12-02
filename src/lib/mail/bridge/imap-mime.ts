/**
 * MIME structure for the bridge's FETCH: the part tree of an RFC 822 message, read on its octets
 * ("binary" string, one character per octet), so every offset and size is in octets as IMAP counts them.
 */
import { imapString } from "./imap-parse.ts";

export type MimePart = {
  header: string;
  body: string;
  type: string;
  subtype: string;
  params: Record<string, string>;
  children: MimePart[];
  /** For message/rfc822: the enclosed message. */
  message?: MimePart;
};

export function splitHeader(raw: string): { header: string; body: string } {
  const crlf = raw.indexOf("\r\n\r\n");
  const lf = raw.indexOf("\n\n");
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) return { header: raw.slice(0, crlf + 4), body: raw.slice(crlf + 4) };
  if (lf >= 0) return { header: raw.slice(0, lf + 2), body: raw.slice(lf + 2) };
  return { header: raw, body: "" };
}

/** Header fields in order, unfolded; names lower-cased. */
export function headerFields(header: string): Array<{ name: string; value: string; raw: string }> {
  const out: Array<{ name: string; value: string; raw: string }> = [];
  for (const line of header.split(/\r?\n/)) {
    if (!line) continue;
    if (/^[ \t]/.test(line) && out.length) {
      const last = out[out.length - 1]!;
      last.value += ` ${line.trim()}`;
      last.raw += `\r\n${line}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    out.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim(), raw: line });
  }
  return out;
}

function field(header: string, name: string): string | null {
  return headerFields(header).find((f) => f.name === name)?.value ?? null;
}

/** `text/plain; charset="utf-8"` → type, subtype, params (names lower-cased). */
export function contentType(value: string | null): { type: string; subtype: string; params: Record<string, string> } {
  const [main = "", ...rest] = (value ?? "text/plain").split(";");
  const [type = "text", subtype = "plain"] = main.trim().toLowerCase().split("/");
  return { type: type || "text", subtype: subtype || "plain", params: parseParams(rest.join(";")) };
}

function parseParams(text: string): Record<string, string> {
  const params: Record<string, string> = {};
  const re = /\s*([^=;\s]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const value = m[2]!.trim();
    params[m[1]!.toLowerCase()] = value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value;
  }
  return params;
}

export function parsePart(raw: string, defaultType = "text/plain", depth = 0): MimePart {
  const { header, body } = splitHeader(raw);
  const { type, subtype, params } = contentType(field(header, "content-type") ?? defaultType);
  const part: MimePart = { header, body, type, subtype, params, children: [] };
  if (depth > 20) return part;
  if (type === "multipart" && params.boundary) {
    const delimiter = `--${params.boundary}`;
    const pieces = body.split(new RegExp(`(?:^|\\r?\\n)${delimiter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    // pieces[0] is the preamble; a piece starting with "--" is the close delimiter and the epilogue.
    for (const piece of pieces.slice(1)) {
      if (piece.startsWith("--")) break;
      const content = piece.replace(/^[ \t]*\r?\n/, "");
      part.children.push(parsePart(content, subtype === "digest" ? "message/rfc822" : "text/plain", depth + 1));
    }
  } else if (type === "message" && subtype === "rfc822") {
    part.message = parsePart(body, "text/plain", depth + 1);
  }
  return part;
}

/** The part a section path names (`1.2`), or null. Part 1 of a non-multipart message is its body. */
export function partAt(root: MimePart, path: number[]): MimePart | null {
  let current: MimePart = root;
  for (const n of path) {
    if (current.type === "message" && current.message) current = current.message;
    if (current.type === "multipart") {
      const next = current.children[n - 1];
      if (!next) return null;
      current = next;
    } else if (n !== 1) {
      return null;
    }
  }
  return current;
}

const lines = (text: string) => (text.match(/\n/g)?.length ?? 0) + (text.length && !text.endsWith("\n") ? 1 : 0);

function paramList(params: Record<string, string>): string {
  const entries = Object.entries(params);
  return entries.length ? `(${entries.map(([k, v]) => `${imapString(k.toUpperCase())} ${imapString(v)}`).join(" ")})` : "NIL";
}

/** RFC 3501 BODYSTRUCTURE (extended = true) or BODY. */
export function bodyStructure(part: MimePart, extended = true): string {
  if (part.type === "multipart") {
    const kids = part.children.length ? part.children.map((c) => bodyStructure(c, extended)).join("") : bodyStructure({ ...part, type: "text", subtype: "plain", children: [] }, extended);
    const ext = extended ? ` ${paramList(part.params)} NIL NIL NIL` : "";
    return `(${kids} ${imapString(part.subtype.toUpperCase())}${ext})`;
  }
  const id = field(part.header, "content-id");
  const description = field(part.header, "content-description");
  const encoding = (field(part.header, "content-transfer-encoding") ?? "7BIT").toUpperCase();
  const base = `${imapString(part.type.toUpperCase())} ${imapString(part.subtype.toUpperCase())} ${paramList(part.params)} ${imapString(id)} ${imapString(description)} ${imapString(encoding)} ${part.body.length}`;
  let tail = "";
  if (part.type === "text") tail = ` ${lines(part.body)}`;
  else if (part.type === "message" && part.subtype === "rfc822" && part.message) {
    tail = ` ${envelope(part.message.header)} ${bodyStructure(part.message, extended)} ${lines(part.body)}`;
  }
  let ext = "";
  if (extended) {
    const disposition = field(part.header, "content-disposition");
    const disp = disposition ? (() => {
      const [kind = "", ...rest] = disposition.split(";");
      return `(${imapString(kind.trim().toUpperCase())} ${paramList(parseParams(rest.join(";")))})`;
    })() : "NIL";
    ext = ` NIL ${disp} NIL NIL`;
  }
  return `(${base}${tail}${ext})`;
}

function addressList(value: string | null): string {
  if (!value) return "NIL";
  const out: string[] = [];
  // Split on commas outside quotes and angle brackets.
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = "";
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "<") depth += 1;
    else if (!quoted && ch === ">") depth = Math.max(0, depth - 1);
    if (ch === "," && !quoted && depth === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  parts.push(current);
  for (const piece of parts) {
    const text = piece.trim();
    if (!text) continue;
    const angle = /^(.*?)<([^>]*)>\s*$/.exec(text);
    const name = angle ? angle[1]!.trim().replace(/^"|"$/g, "") || null : null;
    const addr = (angle ? angle[2]! : text).trim();
    const at = addr.lastIndexOf("@");
    const mailbox = at >= 0 ? addr.slice(0, at) : addr;
    const host = at >= 0 ? addr.slice(at + 1) : null;
    out.push(`(${imapString(name)} NIL ${imapString(mailbox)} ${imapString(host)})`);
  }
  return out.length ? `(${out.join("")})` : "NIL";
}

/** RFC 3501 ENVELOPE from a header block. Values stay as the octets sent (encoded words untouched). */
export function envelope(header: string): string {
  const get = (name: string) => field(header, name);
  const from = get("from");
  const sender = get("sender") ?? from;
  const replyTo = get("reply-to") ?? from;
  return `(${imapString(get("date"))} ${imapString(get("subject"))} ${addressList(from)} ${addressList(sender)} ${addressList(replyTo)} ${addressList(get("to"))} ${addressList(get("cc"))} ${addressList(get("bcc"))} ${imapString(get("in-reply-to"))} ${imapString(get("message-id"))})`;
}

/**
 * The octets of a FETCH section: "" (whole), HEADER, TEXT, HEADER.FIELDS (..), HEADER.FIELDS.NOT (..),
 * MIME, and part numbers (`1.2`, `1.2.TEXT`). Null when the part does not exist.
 */
export function sectionOf(raw: string, section: string): string | null {
  const spec = section.trim();
  if (!spec) return raw;
  const match = /^((?:\d+\.)*\d+)?\.?(HEADER\.FIELDS\.NOT|HEADER\.FIELDS|HEADER|TEXT|MIME)?\s*(?:\((.*)\))?$/i.exec(spec);
  if (!match) return null;
  const path = match[1] ? match[1].split(".").map(Number) : [];
  const which = (match[2] ?? "").toUpperCase();
  const root = parsePart(raw);
  let part: MimePart | null = path.length ? partAt(root, path) : root;
  if (!part) return null;
  if (!which) return path.length ? part.body : raw;
  if (which === "MIME") return path.length ? part.header : null;
  // HEADER / TEXT of a message/rfc822 part apply to the enclosed message.
  if (path.length && part.type === "message" && part.message) part = part.message;
  if (which === "TEXT") return part.body;
  if (which === "HEADER") return part.header;
  const names = new Set((match[3] ?? "").split(/\s+/).filter(Boolean).map((n) => n.replace(/^"|"$/g, "").toLowerCase()));
  const keep = headerFields(part.header).filter((f) => (which === "HEADER.FIELDS" ? names.has(f.name) : !names.has(f.name)));
  return `${keep.map((f) => f.raw).join("\r\n")}${keep.length ? "\r\n" : ""}\r\n`;
}
