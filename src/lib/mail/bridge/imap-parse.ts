/**
 * IMAP4rev1 command parsing for the local bridge (RFC 3501 §9, the subset a read-only client sends).
 *
 * Lines are "binary" strings: one character per octet (latin1), so a literal's length in octets is its
 * length here. A quoted string or literal that carries UTF-8 (SEARCH CHARSET UTF-8) is decoded with
 * `utf8Of`.
 */

/** An argument: an atom or string, or a parenthesised list. Sections like `BODY[HEADER]` stay one atom. */
export type ImapToken = string | ImapToken[];

export type ImapCommand = { tag: string; command: string; args: ImapToken[] };

export class ImapParseError extends Error {}

/** Parse one complete command (literals already inlined by the connection as `{n}\r\n<n octets>`). */
export function parseCommand(line: string): ImapCommand {
  const tagMatch = /^([^\s(){%*"\\\]]+) +([A-Za-z]+)/.exec(line);
  if (!tagMatch) throw new ImapParseError("bad command");
  const tag = tagMatch[1]!;
  const command = tagMatch[2]!.toUpperCase();
  const args = tokenize(line.slice(tagMatch[0].length));
  return { tag, command, args };
}

export function tokenize(text: string): ImapToken[] {
  let pos = 0;
  const list = (closing: string | null): ImapToken[] => {
    const out: ImapToken[] = [];
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === " " || ch === "\r" || ch === "\n") {
        pos += 1;
      } else if (ch === "(") {
        pos += 1;
        out.push(list(")"));
      } else if (ch === ")") {
        if (closing !== ")") throw new ImapParseError("unbalanced )");
        pos += 1;
        return out;
      } else if (ch === '"') {
        pos += 1;
        let value = "";
        for (;;) {
          if (pos >= text.length) throw new ImapParseError("unterminated string");
          const c = text[pos++]!;
          if (c === "\\") value += text[pos++] ?? "";
          else if (c === '"') break;
          else value += c;
        }
        out.push(value);
      } else if (ch === "{") {
        const match = /^\{(\d{1,9})\+?\}\r?\n/.exec(text.slice(pos));
        if (!match) throw new ImapParseError("bad literal");
        const size = Number(match[1]);
        pos += match[0].length;
        if (pos + size > text.length) throw new ImapParseError("short literal");
        out.push(text.slice(pos, pos + size));
        pos += size;
      } else {
        // An atom; a `[...]` section (which may hold spaces and parentheses) belongs to it, as may `<n.m>`.
        let value = "";
        while (pos < text.length) {
          const c = text[pos]!;
          if (c === "[") {
            const end = text.indexOf("]", pos);
            if (end < 0) throw new ImapParseError("unterminated section");
            value += text.slice(pos, end + 1);
            pos = end + 1;
          } else if (c === " " || c === "(" || c === ")" || c === "\r" || c === "\n") {
            break;
          } else {
            value += c;
            pos += 1;
          }
        }
        out.push(value);
      }
    }
    if (closing) throw new ImapParseError("unbalanced (");
    return out;
  };
  return list(null);
}

/** Octets of a binary string read as UTF-8. */
export function utf8Of(binary: string): string {
  return Buffer.from(binary, "latin1").toString("utf8");
}

/** A UTF-8 string as a binary string (one character per octet). */
export function binaryOf(text: string): string {
  return Buffer.from(text, "utf8").toString("latin1");
}

/** An IMAP string for a response: quoted when safe, else a literal; NIL for null. */
export function imapString(value: string | null | undefined): string {
  if (value === null || value === undefined) return "NIL";
  const binary = binaryOf(value);
  if (/^[\x20-\x7e]*$/.test(binary) && binary.length < 200) return `"${binary.replace(/(["\\])/g, "\\$1")}"`;
  return `{${binary.length}}\r\n${binary}`;
}

/** A sequence set (`1:3,7,9:*`) as a membership test over numbers, `*` being `max`. */
export function parseSequenceSet(text: string, max: number): (n: number) => boolean {
  const ranges: Array<[number, number]> = [];
  for (const part of text.split(",")) {
    const match = /^(\d+|\*)(?::(\d+|\*))?$/.exec(part);
    if (!match) throw new ImapParseError("bad sequence set");
    const value = (s: string) => (s === "*" ? max : Number(s));
    const a = value(match[1]!);
    const b = match[2] === undefined ? a : value(match[2]);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) throw new ImapParseError("bad sequence set");
    ranges.push([Math.min(a, b), Math.max(a, b)]);
  }
  return (n) => ranges.some(([lo, hi]) => n >= lo && n <= hi);
}
