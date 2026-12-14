/**
 * Reply lines are strings, but an IMAP partial fetch counts octets and may cut a UTF-8 character in two. Each
 * byte of a cut character travels in the string as a lone low surrogate (U+DC80..U+DCFF, as Python's
 * "surrogateescape" does) and is turned back into that byte when the line is written. Mail text must not hold
 * lone surrogates of its own: see `wellFormed`.
 */

/** Mail text with any lone surrogate replaced, as UTF-8 encoding would, so that it cannot pass for a raw byte. */
export function wellFormed(text: string): string {
  return text.replace(/\p{Surrogate}/gu, "�");
}

const escapeBytes = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(0xdc00 + byte)).join("");

const isContinuation = (byte: number) => (byte & 0xc0) === 0x80;

/** At most `length` octets of well-formed `text`, from octet `start`. Past the end there is nothing. */
export function sliceOctets(text: string, start: number, length: number): { text: string; octets: number } {
  const part = new TextEncoder().encode(text).subarray(start, start + length);
  // The tail of a character that began before the slice.
  let from = 0;
  while (from < part.length && isContinuation(part[from]!)) from += 1;
  // The head of a character that ends after it.
  let to = part.length;
  let lead = to - 1;
  while (lead >= from && isContinuation(part[lead]!)) lead -= 1;
  if (lead >= from) {
    const first = part[lead]!;
    const size = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
    if (lead + size > to) to = lead;
  }
  // ignoreBOM: a U+FEFF in the message is three of its octets and must not be swallowed.
  const whole = new TextDecoder("utf-8", { ignoreBOM: true }).decode(part.subarray(from, to));
  return { text: escapeBytes(part.subarray(0, from)) + whole + escapeBytes(part.subarray(to)), octets: part.length };
}

/** What to write to the socket for reply text: the string itself, or bytes when it holds escaped ones. */
export function wireData(text: string): string | Buffer {
  if (!/\p{Surrogate}/u.test(text)) return text;
  const chunks: Buffer[] = [];
  let plain = "";
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code >= 0xdc80 && code <= 0xdcff) {
      chunks.push(Buffer.from(plain, "utf8"), Buffer.from([code - 0xdc00]));
      plain = "";
    } else plain += char;
  }
  chunks.push(Buffer.from(plain, "utf8"));
  return Buffer.concat(chunks);
}
