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
    // `UID FETCH 7 (...)` arrives as command UID with rest "FETCH 7 (...)"; `FETCH 7 (...)` as rest "7 (...)".
    // A plain FETCH names a message sequence number (RFC 3501 §6.4.5), a UID FETCH names a UID.
    const wanted = Number(command === "UID" ? /^FETCH\s+(\d+)/i.exec(rest)?.[1] : /^(\d+)/.exec(rest)?.[1]);
    // An unknown UID or sequence number returns nothing, never another message.
    const index =
      command === "UID"
        ? selected.messages.findIndex((item) => item.uid === wanted)
        : Number.isInteger(wanted) && wanted >= 1 && wanted <= selected.messages.length
          ? wanted - 1
          : -1;
    const mail = index >= 0 ? selected.messages[index] : undefined;
    if (!mail) return [`${tag} OK FETCH`];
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
      `${tag} OK FETCH`,
    ];
  }
  if (["STORE", "COPY", "MOVE", "APPEND", "EXPUNGE", "CREATE", "DELETE", "RENAME"].includes(command)) {
    return [`${tag} NO [CANNOT] read-only bridge`];
  }
  return [`${tag} BAD unsupported`];
}
