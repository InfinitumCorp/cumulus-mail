import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDsn, quotedMessageIds } from "./dsn.ts";

test("quotedMessageIds reads the ids out of quoted headers", () => {
  const raw = "Message-ID: <out-1@mail.example>\nReferences: <a-2@x.test> <b-3@y.test>\nIn-Reply-To: <a-2@x.test>\n";
  assert.deepEqual(quotedMessageIds(raw), ["out-1", "a-2", "b-3"]);
});

test("quotedMessageIds runs in linear time on a header full of unclosed brackets", () => {
  for (const line of ["<".repeat(200_000), "<a@".repeat(100_000)]) {
    const started = performance.now();
    assert.deepEqual(quotedMessageIds(`References: ${line}\n`), []);
    assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
  }
});

test("parseDsn falls back to X-Failed-Recipients", () => {
  const got = parseDsn("X-Failed-Recipients: <Gone@Example.test>, other@example.test\n\nbody");
  assert.deepEqual(got.map((r) => r.recipient), ["gone@example.test", "other@example.test"]);
});

test("parseDsn joins continuation lines and stays linear on a long header", () => {
  const report = "Final-Recipient: rfc822;\n gone@example.test\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550\nno such\n user\n";
  assert.deepEqual(parseDsn(report), [{ recipient: "gone@example.test", action: "failed", status: "5.1.1", diagnostic: "smtp; 550 no such user" }]);
  const started = performance.now();
  parseDsn(`Subject: x\n${"=\n".repeat(200_000)}`);
  assert.ok(performance.now() - started < 1500, `took ${Math.round(performance.now() - started)} ms`);
});
