import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMime } from "../mime.ts";
import type { MailMessage } from "../model.ts";
import { buildRawMessage, encodeWord } from "./message.ts";

// Pure message-builder tests: no database, so they load without the mailbox stack.
function message(subject: string): MailMessage {
  return {
    id: "m-1",
    threadId: "m-1",
    folder: "sent",
    from: { name: "Ada", email: "ada@cumuluscloud.app" },
    to: [{ name: "Bea", email: "bea@example.org" }],
    cc: [],
    subject,
    body: "Body",
    at: "2026-11-01T00:00:00.000Z",
    unread: false,
    starred: false,
    labels: [],
  };
}

const ADA = { name: "Ada", email: "ada@cumuluscloud.app" };
const headerBlock = (raw: string) => raw.slice(0, raw.indexOf("\r\n\r\n"));

test("a plain-ASCII subject too long for one header line is folded, and parses back unchanged", () => {
  for (const subject of ["x".repeat(2500), "word ".repeat(400).trim()]) {
    const raw = buildRawMessage(message(subject), ADA, "cumuluscloud.app");
    const lines = headerBlock(raw).split("\r\n");
    assert.ok(lines.every((line) => line.length <= 998), `longest ${Math.max(...lines.map((line) => line.length))}`);
    assert.equal(parseMime(raw).subject, subject);
  }
});

test("a plain-ASCII subject that fits stays readable, not encoded", () => {
  const short = "a".repeat(900);
  assert.equal(encodeWord(short), short);
  const raw = buildRawMessage(message("Quarterly numbers"), ADA, "cumuluscloud.app");
  assert.match(headerBlock(raw), /^Subject: Quarterly numbers$/m);
});
