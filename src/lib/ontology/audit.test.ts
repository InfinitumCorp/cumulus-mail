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
