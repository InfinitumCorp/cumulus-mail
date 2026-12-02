/**
 * Small IMAP pieces for the local bridge: modified UTF-7 mailbox names (RFC 3501 §5.1.3), IMAP dates,
 * and the SEARCH key tree (RFC 3501 §6.4.4).
 */
import { ImapParseError, utf8Of, type ImapToken } from "./imap-parse.ts";
import type { BridgeSearchCriteria } from "./search.ts";

/* ---------- modified UTF-7 ---------- */

export function encodeMailboxName(name: string): string {
  let out = "";
  let pending = "";
  const flush = () => {
    if (!pending) return;
    const bytes = Buffer.alloc(pending.length * 2);
    for (let i = 0; i < pending.length; i += 1) bytes.writeUInt16BE(pending.charCodeAt(i), i * 2);
    out += `&${bytes.toString("base64").replace(/=+$/, "").replace(/\//g, ",")}-`;
    pending = "";
  };
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (ch.length === 1 && code >= 0x20 && code <= 0x7e) {
      flush();
      out += ch === "&" ? "&-" : ch;
    } else {
      pending += ch;
    }
  }
  flush();
  return out;
}

export function decodeMailboxName(name: string): string {
  return name.replace(/&([^-]*)-/g, (_, b64: string) => {
    if (!b64) return "&";
    const bytes = Buffer.from(b64.replace(/,/g, "/"), "base64");
    let text = "";
    for (let i = 0; i + 1 < bytes.length; i += 2) text += String.fromCharCode(bytes.readUInt16BE(i));
    return text;
  });
}

/* ---------- dates ---------- */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** INTERNALDATE: `02-Dec-2026 10:00:00 +0000`. */
export function internalDate(iso: string | undefined): string {
  const date = new Date(iso ?? 0);
  const d = Number.isNaN(date.getTime()) ? new Date(0) : date;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

/** A SEARCH date (`1-Feb-1994`) as `YYYY-MM-DD`. */
export function searchDay(value: string): string {
  const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(value);
  const month = match ? MONTHS.findIndex((m) => m.toLowerCase() === match[2]!.toLowerCase()) : -1;
  if (!match || month < 0) throw new ImapParseError("bad date");
  return `${match[3]}-${String(month + 1).padStart(2, "0")}-${match[1]!.padStart(2, "0")}`;
}

/* ---------- SEARCH ---------- */

export type SearchNode =
  | { kind: "all" }
  | { kind: "flag"; flag: string; set: boolean }
  | { kind: "text"; criteria: BridgeSearchCriteria }
  | { kind: "date"; op: "since" | "before" | "on"; day: string }
  | { kind: "uid"; set: string }
  | { kind: "seq"; set: string }
  | { kind: "none" }
  | { kind: "not"; node: SearchNode }
  | { kind: "or"; a: SearchNode; b: SearchNode }
  | { kind: "and"; nodes: SearchNode[] };

const FLAG_KEYS: Record<string, [string, boolean]> = {
  SEEN: ["\\Seen", true],
  UNSEEN: ["\\Seen", false],
  FLAGGED: ["\\Flagged", true],
  UNFLAGGED: ["\\Flagged", false],
  DRAFT: ["\\Draft", true],
  UNDRAFT: ["\\Draft", false],
  ANSWERED: ["\\Answered", true],
  UNANSWERED: ["\\Answered", false],
  DELETED: ["\\Deleted", true],
  UNDELETED: ["\\Deleted", false],
};

const TEXT_KEYS: Record<string, keyof BridgeSearchCriteria> = { TEXT: "text", SUBJECT: "subject", FROM: "from", TO: "to", CC: "to", BCC: "to", BODY: "body" };

/** The SEARCH keys as a tree. `CHARSET x` at the front is accepted (strings are read as UTF-8). */
export function parseSearch(args: ImapToken[]): SearchNode {
  const tokens = [...args];
  if (typeof tokens[0] === "string" && tokens[0].toUpperCase() === "CHARSET") tokens.splice(0, 2);
  let pos = 0;
  const str = (): string => {
    const t = tokens[pos++];
    if (typeof t !== "string") throw new ImapParseError("missing argument");
    return t;
  };
  const one = (): SearchNode => {
    const token = tokens[pos++];
    if (token === undefined) throw new ImapParseError("missing search key");
    if (Array.isArray(token)) return { kind: "and", nodes: parseList(token) };
    const key = token.toUpperCase();
    if (key === "ALL") return { kind: "all" };
    if (key in FLAG_KEYS) {
      const [flag, set] = FLAG_KEYS[key]!;
      return { kind: "flag", flag, set };
    }
    if (key === "NEW") return { kind: "flag", flag: "\\Seen", set: false };
    if (key === "OLD" || key === "UNRECENT") return { kind: "all" };
    if (key === "RECENT") return { kind: "none" };
    if (key in TEXT_KEYS) return { kind: "text", criteria: { [TEXT_KEYS[key]!]: utf8Of(str()) } };
    if (key === "KEYWORD") return (str(), { kind: "none" });
    if (key === "UNKEYWORD") return (str(), { kind: "all" });
    if (key === "SINCE" || key === "SENTSINCE") return { kind: "date", op: "since", day: searchDay(str()) };
    if (key === "BEFORE" || key === "SENTBEFORE") return { kind: "date", op: "before", day: searchDay(str()) };
    if (key === "ON" || key === "SENTON") return { kind: "date", op: "on", day: searchDay(str()) };
    if (key === "UID") return { kind: "uid", set: str() };
    if (key === "NOT") return { kind: "not", node: one() };
    if (key === "OR") {
      const a = one();
      return { kind: "or", a, b: one() };
    }
    if (/^[\d*:,]+$/.test(key)) return { kind: "seq", set: key };
    throw new ImapParseError(`unsupported search key ${key}`);
  };
  const parseList = (list: ImapToken[]): SearchNode[] => {
    const saved = { tokens: tokens.splice(0, tokens.length, ...list), pos };
    pos = 0;
    const nodes: SearchNode[] = [];
    while (pos < tokens.length) nodes.push(one());
    tokens.splice(0, tokens.length, ...saved.tokens);
    pos = saved.pos;
    return nodes;
  };
  const nodes: SearchNode[] = [];
  while (pos < tokens.length) nodes.push(one());
  if (!nodes.length) throw new ImapParseError("empty search");
  return nodes.length === 1 ? nodes[0]! : { kind: "and", nodes };
}

/** Every text leaf, so each can be asked of the server once. */
export function textLeaves(node: SearchNode): Array<Extract<SearchNode, { kind: "text" }>> {
  if (node.kind === "text") return [node];
  if (node.kind === "not") return textLeaves(node.node);
  if (node.kind === "or") return [...textLeaves(node.a), ...textLeaves(node.b)];
  if (node.kind === "and") return node.nodes.flatMap(textLeaves);
  return [];
}
