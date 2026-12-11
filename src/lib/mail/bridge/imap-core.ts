/** IMAP4rev1 subset for the local bridge. Loopback only. Reads the mailbox the token can see. */

export type BridgeFolder = { name: string; messages: BridgeMail[] };
export type BridgeMail = { uid: number; subject: string; from: string; to: string; body: string; seen: boolean; bytes: number };

export type ImapSession = { authed: boolean; folder: string | null };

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

export function imapStep(
  session: ImapSession,
  line: string,
  password: string,
  folders: BridgeFolder[],
): string[] {
  const parsed = parseImap(line);
  if (!parsed) return ["* BAD command"];
  const { tag, command, rest } = parsed;
  if (command === "CAPABILITY") return ["* CAPABILITY IMAP4rev1", `${tag} OK CAPABILITY`];
  if (command === "NOOP") return [`${tag} OK NOOP`];
  if (command === "LOGOUT") return ["* BYE", `${tag} OK LOGOUT`];
  if (command === "LOGIN") {
    const offered = rest.split(/\s+/).slice(1).join(" ").replace(/^"|"$/g, "");
    if (!sameSecret(offered, password)) return [`${tag} NO LOGIN`];
    session.authed = true;
    return [`${tag} OK LOGIN`];
  }
  if (!session.authed) return [`${tag} NO login required`];
  if (command === "LIST" || command === "LSUB") {
    return [...folders.map((folder) => `* LIST () "/" ${quote(folder.name)}`), `${tag} OK LIST`];
  }
  if (command === "SELECT" || command === "EXAMINE") {
    const name = rest.replace(/^"|"$/g, "");
    const folder = folders.find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (!folder) return [`${tag} NO no such mailbox`];
    session.folder = folder.name;
    return [`* ${folder.messages.length} EXISTS`, `* OK [UIDVALIDITY 1]`, `${tag} OK [READ-ONLY] ${command}`];
  }
  const selected = folders.find((item) => item.name === session.folder);
  if ((command === "FETCH" || command === "UID") && selected) {
    // `UID FETCH 1:* (...)` arrives as command UID with rest "FETCH 1:* (...)"; `FETCH 2,4:6 (...)` as rest "2,4:6 (...)".
    // A plain FETCH names message sequence numbers (RFC 3501 §6.4.5), a UID FETCH names UIDs; either may be a
    // sequence set (RFC 3501 §9: n, a:b, a:*, comma lists), answered with one FETCH response per message.
    const set = command === "UID" ? /^FETCH\s+(\S+)/i.exec(rest)?.[1] : /^(\S+)/.exec(rest)?.[1];
    const max = command === "UID" ? selected.messages.reduce((top, item) => Math.max(top, item.uid), 0) : selected.messages.length;
    const ranges = sequenceSet(set ?? "", max);
    // An unknown UID or sequence number returns nothing, never another message.
    const lines: string[] = [];
    selected.messages.forEach((mail, index) => {
      const key = command === "UID" ? mail.uid : index + 1;
      if (ranges.some(([low, high]) => key >= low && key <= high)) lines.push(...fetchResponse(mail, index));
    });
    return [...lines, `${tag} OK FETCH`];
  }
  if (["STORE", "COPY", "MOVE", "APPEND", "EXPUNGE", "CREATE", "DELETE", "RENAME"].includes(command)) {
    return [`${tag} NO [CANNOT] read-only bridge`];
  }
  return [`${tag} BAD unsupported`];
}
