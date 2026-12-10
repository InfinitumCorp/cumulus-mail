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
