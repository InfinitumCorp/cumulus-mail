/** IMAP4rev1 subset for the local bridge. Loopback only. Reads the mailbox the token can see. */

/** `uidValidity` comes from the server's folder numbering (bridge_folders); a stub folder without one reports 1. */
/** `specialUse` is an RFC 6154 attribute such as `\\Sent`, shown in LIST so clients map their folders. */
export type BridgeFolder = { name: string; messages: BridgeMail[]; uidValidity?: number; specialUse?: string };

/** Only the RFC 6154 attributes are passed through; anything else would let a bad folder entry inject into LIST. */
const SPECIAL_USE = new Set(["\\All", "\\Archive", "\\Drafts", "\\Flagged", "\\Junk", "\\Sent", "\\Trash"]);
export type BridgeMail = { uid: number; subject: string; from: string; to: string; body: string; seen: boolean; bytes: number };

/** `failures` counts wrong LOGINs on this connection; `closed` tells the socket owner to hang up. */
export type ImapSession = { authed: boolean; folder: string | null; failures?: number; closed?: boolean };

/** Wrong LOGINs allowed on one connection before the bridge hangs up (slows password guessing by other local programs). */
export const MAX_LOGIN_FAILURES = 3;

function uidNext(folder: BridgeFolder): number {
  return folder.messages.reduce((top, item) => Math.max(top, item.uid), 0) + 1;
}

function validity(folder: BridgeFolder): number {
  const value = folder.uidValidity;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

function findFolder(folders: BridgeFolder[], raw: string): BridgeFolder | undefined {
  const name = raw.replace(/^"|"$/g, "");
  return folders.find((item) => item.name.toLowerCase() === name.toLowerCase());
}

export function assertLoopback(host: string): void {
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new Error("The bridge listens on 127.0.0.1 only");
  }
}

export function parseImap(line: string): { tag: string; command: string; rest: string } | null {
  const match = /^([A-Za-z0-9]{1,20})\s+([A-Za-z]+)\s*(.*)$/.exec(line.trim());
  if (!match) return null;
  return { tag: match[1]!, command: match[2]!.toUpperCase(), rest: match[3] ?? "" };
}

function quote(value: string): string {
  return `"${value.replace(/[\r\n"\\]/g, " ")}"`;
}

/**
 * One client line in, zero or more server lines out.
 * LOGIN checks the local bridge password. It is not the Cumulus ID password and not the mailbox key.
 */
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

/** One `* n FETCH (...)` response: the message as a literal, then the closing parenthesis. */
function fetchResponse(mail: BridgeMail, index: number): string[] {
  // A header field cannot carry a line break: a decoded encoded-word ("=?utf-8?b?...?=") holding CRLF
  // would otherwise add a forged header (a second From:) to the message the mail client shows.
  const field = (value: string) => value.replace(/[\r\n]+/g, " ");
  const body = mail.body.replace(/\r?\n/g, "\r\n");
  const literal = `From: ${field(mail.from)}\r\nTo: ${field(mail.to)}\r\nSubject: ${field(mail.subject)}\r\n\r\n${body}`;
  // An IMAP literal {n} counts octets. `literal.length` counts UTF-16 units, so any non-ASCII text made
  // the client read the wrong number of bytes, and the rest of a crafted message as IMAP responses.
  const octets = new TextEncoder().encode(literal).byteLength;
  return [
    `* ${index + 1} FETCH (UID ${mail.uid} FLAGS (${mail.seen ? "\\Seen" : ""}) RFC822.SIZE ${octets} BODY[] {${octets}}`,
    // The response continues right after the literal's last octet: a line break there would end the
    // FETCH response early and leave a stray ")" line for the client to choke on.
    `${literal})`,
  ];
}

/**
 * SEARCH keys a mail client needs to sync a read-only folder: ALL, SEEN, UNSEEN, UID <set> and a bare
 * sequence set, ANDed together. Returns sequence numbers (or UIDs for UID SEARCH), or null for anything
 * else so the client gets BAD instead of a wrong answer. Capped at 20 keys.
 */
function searchMessages(messages: BridgeMail[], criteria: string, byUid: boolean): number[] | null {
  const keys = criteria.trim().replace(/^CHARSET\s+(US-ASCII|UTF-8)\s+/i, "").split(/\s+/).filter(Boolean);
  if (keys.length === 0 || keys.length > 20) return null;
  const maxUid = messages.reduce((top, item) => Math.max(top, item.uid), 0);
  const tests: Array<(mail: BridgeMail, seq: number) => boolean> = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!.toUpperCase();
    if (key === "ALL") continue;
    if (key === "SEEN") tests.push((mail) => mail.seen);
    else if (key === "UNSEEN") tests.push((mail) => !mail.seen);
    else if (key === "UID") {
      const ranges = sequenceSet(keys[i + 1] ?? "", maxUid);
      if (ranges.length === 0) return null;
      i += 1;
      tests.push((mail) => ranges.some(([low, high]) => mail.uid >= low && mail.uid <= high));
    } else {
      const ranges = sequenceSet(keys[i]!, messages.length);
      if (ranges.length === 0) return null;
      tests.push((_mail, seq) => ranges.some(([low, high]) => seq >= low && seq <= high));
    }
  }
  const hits: number[] = [];
  messages.forEach((mail, index) => {
    if (tests.every((check) => check(mail, index + 1))) hits.push(byUid ? mail.uid : index + 1);
  });
  return hits;
}

export function imapStep(
  session: ImapSession,
  line: string,
  password: string,
  folders: BridgeFolder[],
): string[] {
  const parsed = parseImap(line);
  if (!parsed) return ["* BAD command"];
  const { tag, command, rest } = parsed;
  if (session.closed) return [];
  if (command === "CAPABILITY") return ["* CAPABILITY IMAP4rev1 UNSELECT", `${tag} OK CAPABILITY`];
  if (command === "NOOP") return [`${tag} OK NOOP`];
  if (command === "LOGOUT") {
    session.closed = true;
    return ["* BYE", `${tag} OK LOGOUT`];
  }
  if (command === "LOGIN") {
    const offered = rest.split(/\s+/).slice(1).join(" ").replace(/^"|"$/g, "");
    if (!sameSecret(offered, password)) {
      session.failures = (session.failures ?? 0) + 1;
      if (session.failures >= MAX_LOGIN_FAILURES) {
        session.closed = true;
        return [`${tag} NO LOGIN`, "* BYE too many failed logins"];
      }
      return [`${tag} NO LOGIN`];
    }
    session.failures = 0;
    session.authed = true;
    return [`${tag} OK LOGIN`];
  }
  if (!session.authed) return [`${tag} NO login required`];
  if (command === "LIST" || command === "LSUB") {
    return [...folders.map((folder) => `* LIST (${folder.specialUse && SPECIAL_USE.has(folder.specialUse) ? folder.specialUse : ""}) "/" ${quote(folder.name)}`), `${tag} OK LIST`];
  }
  if (command === "SELECT" || command === "EXAMINE") {
    const folder = findFolder(folders, rest);
    if (!folder) {
      // RFC 3501 §6.3.1: a failed SELECT leaves no mailbox selected.
      session.folder = null;
      return [`${tag} NO no such mailbox`];
    }
    session.folder = folder.name;
    return [
      "* FLAGS (\\Seen)",
      `* ${folder.messages.length} EXISTS`,
      "* 0 RECENT",
      `* OK [UIDVALIDITY ${validity(folder)}]`,
      `* OK [UIDNEXT ${uidNext(folder)}]`,
      "* OK [PERMANENTFLAGS ()]",
      `${tag} OK [READ-ONLY] ${command}`,
    ];
  }
  if (command === "STATUS") {
    // `STATUS "Name" (MESSAGES UIDNEXT ...)`: the name may be quoted; items are answered in the order asked.
    const match = /^("[^"]*"|\S+)\s+\(([A-Za-z ]*)\)\s*$/.exec(rest);
    if (!match) return [`${tag} BAD STATUS`];
    const folder = findFolder(folders, match[1]!);
    if (!folder) return [`${tag} NO no such mailbox`];
    const values: Record<string, number> = {
      MESSAGES: folder.messages.length,
      RECENT: 0,
      UIDNEXT: uidNext(folder),
      UIDVALIDITY: validity(folder),
      UNSEEN: folder.messages.filter((item) => !item.seen).length,
    };
    const items = match[2]!.trim().toUpperCase().split(/\s+/).filter(Boolean);
    if (items.length === 0 || items.some((item) => !(item in values))) return [`${tag} BAD STATUS`];
    return [`* STATUS ${quote(folder.name)} (${items.map((item) => `${item} ${values[item]}`).join(" ")})`, `${tag} OK STATUS`];
  }
  const selected = folders.find((item) => item.name === session.folder);
  // `UID FETCH 1:* (...)` arrives as command UID with rest "FETCH 1:* (...)": split off the sub-command so
  // `UID SEARCH` or `UID STORE` is never answered as if it were a FETCH.
  const byUid = command === "UID";
  const sub = byUid ? (/^([A-Za-z]+)\s*(.*)$/.exec(rest) ?? []) : [];
  const verb = byUid ? (sub[1] ?? "").toUpperCase() : command;
  const args = byUid ? (sub[2] ?? "") : rest;
  if (byUid && !["FETCH", "SEARCH", "STORE", "COPY", "MOVE", "EXPUNGE"].includes(verb)) return [`${tag} BAD UID`];
  if (["FETCH", "SEARCH", "CHECK", "CLOSE", "UNSELECT"].includes(verb) && !selected) return [`${tag} BAD no mailbox selected`];
  if (selected && (verb === "CHECK")) return [`${tag} OK CHECK`];
  if (selected && (verb === "CLOSE" || verb === "UNSELECT")) {
    // Read-only bridge: CLOSE expunges nothing (RFC 3501 §6.4.2), it only deselects, like UNSELECT (RFC 3691).
    session.folder = null;
    return [`${tag} OK ${verb}`];
  }
  if (verb === "SEARCH" && selected) {
    const hits = searchMessages(selected.messages, args, byUid);
    if (!hits) return [`${tag} BAD SEARCH`];
    return [`* SEARCH${hits.map((item) => ` ${item}`).join("")}`, `${tag} OK SEARCH`];
  }
  if (verb === "FETCH" && selected) {
    // A plain FETCH names message sequence numbers (RFC 3501 §6.4.5), a UID FETCH names UIDs; either may be a
    // sequence set (RFC 3501 §9: n, a:b, a:*, comma lists), answered with one FETCH response per message.
    const set = /^(\S+)/.exec(args)?.[1];
    const max = byUid ? selected.messages.reduce((top, item) => Math.max(top, item.uid), 0) : selected.messages.length;
    const ranges = sequenceSet(set ?? "", max);
    // An unknown UID or sequence number returns nothing, never another message.
    const lines: string[] = [];
    selected.messages.forEach((mail, index) => {
      const key = byUid ? mail.uid : index + 1;
      if (ranges.some(([low, high]) => key >= low && key <= high)) lines.push(...fetchResponse(mail, index));
    });
    return [...lines, `${tag} OK FETCH`];
  }
  if (byUid) return [`${tag} NO [CANNOT] read-only bridge`];
  if (["STORE", "COPY", "MOVE", "APPEND", "EXPUNGE", "CREATE", "DELETE", "RENAME"].includes(command)) {
    return [`${tag} NO [CANNOT] read-only bridge`];
  }
  return [`${tag} BAD unsupported`];
}
