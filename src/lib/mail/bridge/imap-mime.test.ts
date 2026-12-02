import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFetchItems, renderFetch } from "./imap-fetch.ts";
import { bodyStructure, envelope, parsePart, sectionOf } from "./imap-mime.ts";
import { binaryOf, imapString, parseCommand, parseSequenceSet, tokenize } from "./imap-parse.ts";
import { decodeMailboxName, encodeMailboxName, internalDate, parseSearch, searchDay } from "./imap-util.ts";

const MULTI = [
  "From: \"Ada L\" <ada@example.com>, bob@example.org",
  "To: bea@cumuluscloud.app",
  "Subject: Report",
  "Content-Type: multipart/mixed; boundary=\"XX\"",
  "",
  "preamble",
  "--XX",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hello",
  "--XX",
  "Content-Type: application/pdf; name=\"r.pdf\"",
  "Content-Transfer-Encoding: base64",
  "Content-Disposition: attachment; filename=\"r.pdf\"",
  "",
  "JVBERi0=",
  "--XX--",
  "epilogue",
].join("\r\n");

test("modified UTF-7 mailbox names round-trip, with & escaped", () => {
  for (const name of ["INBOX", "Счета", "A&B", "日本語 notes", "mix Ü & ü"]) {
    assert.equal(decodeMailboxName(encodeMailboxName(name)), name);
  }
  assert.equal(encodeMailboxName("A&B"), "A&-B");
  assert.equal(encodeMailboxName("Счета"), "&BCEERwQ1BEIEMA-");
});

test("sequence sets, star and reversed ranges", () => {
  const set = parseSequenceSet("1:3,7,9:*", 12);
  assert.deepEqual([1, 2, 3, 4, 7, 8, 9, 12, 13].map(set), [true, true, true, false, true, false, true, true, false]);
  assert.equal(parseSequenceSet("5:2", 9)(3), true);
  assert.throws(() => parseSequenceSet("1:x", 9));
});

test("the tokenizer keeps sections whole and reads quoted strings and literals", () => {
  assert.deepEqual(tokenize('1:* (UID BODY.PEEK[HEADER.FIELDS (FROM TO)]<0.512>)'), ["1:*", ["UID", "BODY.PEEK[HEADER.FIELDS (FROM TO)]<0.512>"]]);
  assert.deepEqual(parseCommand('a1 LOGIN "me \\"x\\"" {3}\r\nabc'), { tag: "a1", command: "LOGIN", args: ['me "x"', "abc"] });
  assert.throws(() => tokenize("(unbalanced"));
});

test("imapString quotes plain ASCII and sends anything else as a literal in octets", () => {
  assert.equal(imapString(null), "NIL");
  assert.equal(imapString('say "hi"'), '"say \\"hi\\""');
  const literal = imapString("Привет");
  assert.equal(literal, `{12}\r\n${binaryOf("Привет")}`);
});

test("MIME: parts, sections and the BODYSTRUCTURE of a multipart message", () => {
  const root = parsePart(MULTI);
  assert.equal(root.type, "multipart");
  assert.equal(root.children.length, 2);
  assert.equal(sectionOf(MULTI, "1"), "Hello");
  assert.equal(sectionOf(MULTI, "2"), "JVBERi0=");
  assert.match(sectionOf(MULTI, "2.MIME")!, /^Content-Type: application\/pdf/);
  assert.equal(sectionOf(MULTI, "3"), null);
  assert.equal(sectionOf(MULTI, "HEADER.FIELDS (SUBJECT)"), "Subject: Report\r\n\r\n");
  assert.doesNotMatch(sectionOf(MULTI, "HEADER.FIELDS.NOT (SUBJECT)")!, /Subject/);
  const structure = bodyStructure(root, true);
  assert.match(structure, /^\(\("TEXT" "PLAIN" \("CHARSET" "utf-8"\) NIL NIL "7BIT" 5 1 NIL NIL NIL NIL\)/);
  assert.match(structure, /\("APPLICATION" "PDF" \("NAME" "r.pdf"\) NIL NIL "BASE64" 8 NIL \("ATTACHMENT" \("FILENAME" "r.pdf"\)\) NIL NIL\)/);
  assert.match(structure, / "MIXED" \("BOUNDARY" "XX"\) NIL NIL NIL\)$/);
});

test("ENVELOPE splits address lists outside quotes", () => {
  const header = parsePart(MULTI).header;
  assert.match(envelope(header), /\(\("Ada L" NIL "ada" "example.com"\)\(NIL NIL "bob" "example.org"\)\)/);
});

test("FETCH items: macros, partials, and RFC822.SIZE in octets", () => {
  assert.deepEqual(parseFetchItems("FAST").map((i) => i.kind), ["FLAGS", "INTERNALDATE", "RFC822.SIZE"]);
  const items = parseFetchItems(["RFC822.SIZE", "BODY.PEEK[1]<1.3>"]);
  const raw = binaryOf(MULTI.replace("Hello", "Hé"));
  const out = renderFetch(items, { uid: 9, flags: [], bytes: raw }, true);
  assert.ok(out.startsWith(`(UID 9 RFC822.SIZE ${Buffer.byteLength(MULTI.replace("Hello", "Hé"))} BODY[1]<1> {2}\r\n`));
});

test("SEARCH keys, dates and INTERNALDATE", () => {
  assert.equal(searchDay("1-Feb-1994"), "1994-02-01");
  assert.throws(() => searchDay("1994-02-01"));
  assert.equal(internalDate("2026-12-02T10:05:09Z"), "02-Dec-2026 10:05:09 +0000");
  const node = parseSearch(tokenize("CHARSET UTF-8 OR UNSEEN FROM ada NOT (SINCE 1-Dec-2026 DELETED)"));
  assert.equal(node.kind, "and");
  assert.throws(() => parseSearch(tokenize("LARGER 10")));
});
