import test from "node:test";
import assert from "node:assert/strict";
import { canAddDoc, cleanDocTitle, docExcerpt, MAX_DOC_BODY, MAX_DOCS, newDoc, sanitizeDocs, sortDocs, wordCount, withDocBody, withDocTitle } from "./docs.ts";

test("a new document is titled, empty and stamped", () => {
  const doc = newDoc("  Quarterly notes ", new Date("2026-11-29T10:00:00Z"));
  assert.match(doc.id, /^doc-[0-9a-f]{24}$/);
  assert.equal(doc.title, "Quarterly notes");
  assert.equal(doc.body, "");
  assert.equal(doc.at, "2026-11-29T10:00:00.000Z");
});

test("an empty title falls back to Untitled document", () => {
  assert.equal(newDoc("   ").title, "Untitled document");
  assert.equal(cleanDocTitle("line\r\nbreaks\ttabbed"), "line breaks tabbed");
});

test("word count ignores surrounding and repeated space", () => {
  assert.equal(wordCount(""), 0);
  assert.equal(wordCount("   "), 0);
  assert.equal(wordCount("one  two\nthree"), 3);
});

test("the excerpt is one line and clipped", () => {
  assert.equal(docExcerpt("first\n\nsecond   third"), "first second third");
  const long = docExcerpt("x".repeat(400), 100);
  assert.equal(long.length, 100);
  assert.ok(long.endsWith("…"));
});

test("edits stamp the time and clamp the body", () => {
  const doc = newDoc("Notes", new Date("2026-11-01T00:00:00Z"));
  const edited = withDocBody([doc], doc.id, "y".repeat(MAX_DOC_BODY + 10), new Date("2026-11-29T12:00:00Z"));
  assert.equal(edited[0]!.body.length, MAX_DOC_BODY);
  assert.equal(edited[0]!.at, "2026-11-29T12:00:00.000Z");
  const renamed = withDocTitle(edited, doc.id, "  Renamed  ");
  assert.equal(renamed[0]!.title, "Renamed");
  assert.deepEqual(withDocTitle(edited, doc.id, "   "), edited, "an empty rename changes nothing");
});

test("the list sorts by newest edit", () => {
  const a = { ...newDoc("A"), at: "2026-11-01T00:00:00.000Z" };
  const b = { ...newDoc("B"), at: "2026-11-03T00:00:00.000Z" };
  const c = { ...newDoc("C"), at: "2026-11-02T00:00:00.000Z" };
  assert.deepEqual(sortDocs([a, b, c]).map((doc) => doc.title), ["B", "C", "A"]);
});

test("a stored payload is sanitized: ids checked, duplicates dropped, caps kept", () => {
  const doc = newDoc("Keep");
  const payload = [
    doc,
    { ...doc }, // duplicate id
    { id: "evil", title: "x", body: "y", at: "2026-11-01T00:00:00Z" }, // wrong id shape
    { id: "doc-0123456789abcdef01234567", title: "No date", body: 42, at: "not a date" },
    null,
  ];
  const clean = sanitizeDocs(payload);
  assert.equal(clean.length, 2);
  assert.equal(clean[0]!.id, doc.id);
  assert.equal(clean[1]!.title, "No date");
  assert.equal(clean[1]!.body, "");
  assert.equal(clean[1]!.at, new Date(0).toISOString());
  assert.deepEqual(sanitizeDocs("not an array"), []);
});

test("canAddDoc stops at the cap the server keeps", () => {
  const docs = Array.from({ length: MAX_DOCS - 1 }, (_, index) => newDoc(`d${index}`));
  assert.equal(canAddDoc(docs), true);
  assert.equal(canAddDoc([...docs, newDoc("last")]), false);
});
