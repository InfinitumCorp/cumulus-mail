import assert from "node:assert/strict";
import { test } from "node:test";
import type { MailMessage } from "./model.ts";
import { applySieve, parseSieve } from "./sieve.ts";

function msg(extra: Partial<MailMessage> = {}): MailMessage {
  return {
    id: "m1",
    threadId: "m1",
    folder: "inbox",
    from: { name: "Vyral Billing", email: "billing@vyral.example" },
    to: [{ name: "Ada Lovelace", email: "ada@cumuluscloud.app" }],
    cc: [],
    subject: "Your invoice",
    body: "Body",
    at: "2026-11-01T10:00:00.000Z",
    unread: true,
    starred: false,
    labels: [],
    ...extra,
  } as MailMessage;
}

test("sieve: a # inside a quoted string is text, not a comment", () => {
  const source = ['if header :contains "Subject" "Order #123" { # a real comment', '  fileinto "archive"; # another', "}"].join("\n");
  const rules = parseSieve(source);
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0]!.conditions, [{ field: "subject", op: "contains", value: "Order #123" }]);
  assert.equal(applySieve(msg({ subject: "Re: order #123 shipped" }), source).folder, "archive");
  assert.equal(applySieve(msg({ subject: "Order 123" }), source).folder, "inbox");
});

test("sieve: a label with # is kept whole; whole-line comments still ignored", () => {
  const source = ["# header comment", 'if header :contains "From" "vyral" {', '  fileinto "label:Team #1";', "}"].join("\n");
  assert.deepEqual(applySieve(msg(), source).labels, ["Team #1"]);
});

test("sieve :is on Subject is the whole subject, not one word of it", () => {
  const rule = (value: string) => `if header :is "Subject" "${value}" {\n  fileinto "archive";\n}`;
  assert.equal(applySieve(msg(), rule("your invoice")).folder, "archive");
  assert.equal(applySieve(msg(), rule("invoice")).folder, "inbox");
  assert.equal(applySieve(msg(), rule("Your")).folder, "inbox");
});

test("sieve :is on From/To matches one person's address, name, or both", () => {
  const from = (value: string) => `if address :is "From" "${value}" {\n  fileinto "archive";\n}`;
  assert.equal(applySieve(msg(), from("BILLING@vyral.example")).folder, "archive");
  assert.equal(applySieve(msg(), from("Vyral Billing")).folder, "archive");
  assert.equal(applySieve(msg(), from("vyral billing billing@vyral.example")).folder, "archive");
  assert.equal(applySieve(msg(), from("Billing")).folder, "inbox");
  assert.equal(applySieve(msg(), from("vyral.example")).folder, "inbox");
  const to = `if header :is "To" "ada@cumuluscloud.app" {\n  fileinto "label:Me";\n}`;
  assert.deepEqual(applySieve(msg({ to: [], cc: [{ name: "", email: "ada@cumuluscloud.app" }] }), to).labels, ["Me"]);
  // An empty display name is not a match for an empty value.
  assert.equal(applySieve(msg({ from: { name: "", email: "x@y.example" } }), from("")).folder, "inbox");
});

test("sieve :contains is unchanged: a substring of name or address", () => {
  const source = 'if header :contains "From" "vyral.ex" {\n  addflag "\\Starred";\n}';
  assert.equal(applySieve(msg(), source).starred, true);
});

test("sieve addflag takes the RFC 5228 escaped form and IMAP's \\Flagged as a star", () => {
  for (const flag of ["\\\\Starred", "\\\\Flagged", "\\Flagged"]) {
    const source = `if header :contains "From" "vyral.ex" {\n  addflag "${flag}";\n}`;
    assert.equal(applySieve(msg(), source).starred, true, flag);
  }
  assert.throws(() => parseSieve('if header :is "Subject" "x" {\n  addflag "\\\\Seen";\n}'), /unsupported action/);
});
