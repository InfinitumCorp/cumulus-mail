import test from "node:test";
import assert from "node:assert/strict";
import { OntologyAuditLog, AUDIT_GENESIS_HASH, verifyAuditChain } from "./audit.ts";

const base = { objectType: "Message", params: {}, outcome: "dry_run" as const, changes: [] };
const fixed = () => new Date("2026-01-01T00:00:00Z");

test("audit: list filters by actor, object type and id, and returns copies", () => {
  const log = new OntologyAuditLog({ now: fixed });
  assert.equal(log.headHash, AUDIT_GENESIS_HASH);
  log.append({ ...base, actor: "a", action: "mark_read", objectId: "m1" });
  log.append({ ...base, actor: "b", action: "mark_read", objectId: "m2" });
  assert.equal(log.list({ actor: "a" }).length, 1);
  assert.equal(log.list({ objectId: "m2" })[0].actor, "b");
  assert.equal(log.list({ objectType: "Thread" }).length, 0);
  const copy = log.list()[0];
  copy.actor = "evil";
  assert.equal(log.list()[0].actor, "a");
  assert.equal(log.verify().ok, true);
});

test("audit: appended entries are chained and the input is not aliased", () => {
  const log = new OntologyAuditLog({ now: fixed });
  const params = { x: 1 };
  const e1 = log.append({ ...base, actor: "a", action: "x", objectId: "m1", params });
  params.x = 2;
  const e2 = log.append({ ...base, actor: "a", action: "x", objectId: "m1" });
  assert.equal(e2.prevHash, e1.hash);
  assert.deepEqual(log.list()[0].params, { x: 1 });
});

test("audit: verifyAuditChain detects tampering and broken links", () => {
  const log = new OntologyAuditLog({ now: fixed });
  log.append({ ...base, actor: "a", action: "x", objectId: "m1" });
  log.append({ ...base, actor: "a", action: "x", objectId: "m2" });
  const entries = log.list();
  assert.deepEqual(verifyAuditChain(entries), []);
  const tampered = entries.map((e, i) => (i === 0 ? { ...e, actor: "evil" } : e));
  assert.ok(verifyAuditChain(tampered).length > 0);
  assert.ok(verifyAuditChain([entries[1]]).length > 0);
});

test("audit: file-backed log reloads, keeps chaining, and refuses a tampered file", async () => {
  const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "onto-audit-"));
  const file = join(dir, "audit.jsonl");
  try {
    const a = new OntologyAuditLog({ now: fixed, file });
    a.append({ ...base, actor: "a", action: "x", objectId: "m1" });
    const head = a.headHash;
    const b = new OntologyAuditLog({ now: fixed, file });
    assert.equal(b.length, 1);
    assert.equal(b.headHash, head);
    const e2 = b.append({ ...base, actor: "a", action: "x", objectId: "m2" });
    assert.equal(e2.prevHash, head);
    assert.equal(new OntologyAuditLog({ file }).verify().ok, true);
    writeFileSync(file, readFileSync(file, "utf8").replace('"actor":"a"', '"actor":"z"'));
    assert.throws(() => new OntologyAuditLog({ file }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: verifyAuditChain detects reordered and dropped middle entries", () => {
  const log = new OntologyAuditLog({ now: fixed });
  for (const id of ["m1", "m2", "m3"]) log.append({ ...base, actor: "a", action: "x", objectId: id });
  const [e1, e2, e3] = log.list();
  assert.deepEqual(verifyAuditChain([e1, e2, e3]), []);
  assert.ok(verifyAuditChain([e1, e3]).length > 0, "dropped middle entry");
  assert.ok(verifyAuditChain([e2, e1, e3]).length > 0, "reordered entries");
});

test("audit: mutating params after append does not break chain verification", () => {
  const log = new OntologyAuditLog({ now: fixed });
  const params = { labels: ["a"] };
  log.append({ ...base, actor: "a", action: "apply_label", objectId: "m1", params });
  params.labels.push("evil");
  assert.equal(log.verify().ok, true);
  assert.deepEqual(log.list()[0].params, { labels: ["a"] });
});
