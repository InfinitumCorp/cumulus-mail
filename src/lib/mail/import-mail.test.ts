import assert from "node:assert/strict";
import { test } from "node:test";
import { messagesFromMailFile, splitMbox } from "./import-mail.ts";

const MBOX = [
  "From ada@example.com Thu Jan  1 00:00:00 2024",
  "From: Ada <ada@example.com>",
  "Subject: Hi",
  "",
  "line",
  ">From the start",
  ">>From quoted once",
  ">not a from line",
  "",
  "From bob@example.com Thu Jan  1 00:00:00 2024",
  "From: Bob <bob@example.com>",
  "Subject: Two",
  "",
  "body2",
  "",
].join("\r\n");

test("splitMbox: one chunk per message; mboxrd removes exactly one '>' from each escaped From line", () => {
  const parts = splitMbox(MBOX);
  assert.equal(parts.length, 2);
  assert.match(parts[0]!, /\nFrom the start\n>From quoted once\n>not a from line$/);
  assert.match(parts[1]!, /^From bob@example\.com /);
  assert.deepEqual(splitMbox("From: Ada <ada@example.com>\n\nnot an mbox"), ["From: Ada <ada@example.com>\n\nnot an mbox"]);
});

test("messagesFromMailFile: an mbox becomes its messages with unescaped bodies", async () => {
  const messages = await messagesFromMailFile(MBOX, "2024-01-01T00:00:00.000Z");
  assert.deepEqual(
    messages.map((m) => [m.from.email, m.subject]),
    [
      ["ada@example.com", "Hi"],
      ["bob@example.com", "Two"],
    ],
  );
  assert.equal(messages[0]!.body.split("\n").slice(1, 3).join("|"), "From the start|>From quoted once");
  assert.equal(messages[0]!.id === messages[1]!.id, false);
});

test("an mbox exported by data-export imports back with every From-like line intact", async () => {
  const { mboxEntry } = await import("./data-export.ts");
  const body = "From the top\n>From once\n>>From twice\nplain";
  const raw = `From: Ada <ada@example.com>\r\nSubject: Round trip\r\n\r\n${body.replace(/\n/g, "\r\n")}\r\n`;
  const message = { from: { name: "Ada", email: "ada@example.com" }, at: "2024-01-01T00:00:00.000Z" } as Parameters<typeof mboxEntry>[0];
  const mbox = mboxEntry(message, raw) + mboxEntry(message, raw);
  const back = await messagesFromMailFile(mbox, "2024-01-01T00:00:00.000Z");
  assert.equal(back.length, 2);
  assert.equal(back[0]!.body.trim(), body);
});

test("messagesFromMailFile: an 8-bit KOI8-R mbox read as bytes keeps its text (no U+FFFD)", async () => {
  // "Привет" in KOI8-R; not valid UTF-8.
  const koi = [0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4];
  const head = new TextEncoder().encode(
    "From ada@example.com Thu Jan  1 00:00:00 2024\r\nFrom: Ada <ada@example.com>\r\nSubject: KOI\r\nContent-Type: text/plain; charset=koi8-r\r\nContent-Transfer-Encoding: 8bit\r\n\r\n",
  );
  const bytes = new Uint8Array([...head, ...koi, 0x0d, 0x0a]);
  const [message] = await messagesFromMailFile(bytes, "2024-01-01T00:00:00.000Z");
  assert.ok(message);
  assert.equal(message.subject, "KOI");
  assert.match(message.body, /Привет/);
  assert.doesNotMatch(message.body, /\uFFFD/);
});

test("messagesFromMailFile: a UTF-8 file gives the same ids whether passed as text or bytes", async () => {
  const fromText = await messagesFromMailFile(MBOX, "2024-01-01T00:00:00.000Z");
  const fromBytes = await messagesFromMailFile(new TextEncoder().encode(MBOX), "2024-01-01T00:00:00.000Z");
  assert.deepEqual(fromBytes.map((m) => m.id), fromText.map((m) => m.id));
});
