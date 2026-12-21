import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUDIT_GENESIS_HASH, AuditChainError, OntologyAuditLog, verifyAuditChain, type AuditEntryInput } from "./audit.ts";

const at = () => new Date("2026-01-02T03:04:05.000Z");
const input = (over: Partial<AuditEntryInput> = {}): AuditEntryInput => ({
  actor: "user:a",
  action: "message.archive",
  objectType: "Message",
  objectId: "m1",
  params: { reason: "x" },
  outcome: "committed",
  changes: [],
  ...over,
});

test("audit: an empty log is intact and its head is the genesis hash", () => {
  const log = new OntologyAuditLog({ now: at });
  assert.equal(log.length, 0);
  assert.equal(log.headHash, AUDIT_GENESIS_HASH);
  assert.deepEqual(log.verify(), { ok: true, problems: [] });
});

test("audit: append chains entries, stamps time, and defaults reasons", () => {
  const log = new OntologyAuditLog({ now: at });
  const a = log.append(input());
  const b = log.append(input({ objectId: "m2", reasons: ["because"] }));
  assert.equal(a.seq, 1);
  assert.equal(a.prevHash, AUDIT_GENESIS_HASH);
  assert.deepEqual(a.reasons, []);
  assert.equal(a.at, "2026-01-02T03:04:05.000Z");
  assert.equal(b.prevHash, a.hash);
  assert.equal(log.headHash, b.hash);
  assert.deepEqual(b.reasons, ["because"]);
});

test("audit: later changes to the caller's input do not alter the stored entry", () => {
  const log = new OntologyAuditLog({ now: at });
  const inp = input({ params: { nested: { n: 1 } }, reasons: ["r"] });
  log.append(inp);
  (inp.params.nested as { n: number }).n = 99;
  inp.reasons!.push("tampered");
  assert.deepEqual(log.list()[0].params, { nested: { n: 1 } });
  assert.deepEqual(log.list()[0].reasons, ["r"]);
  assert.equal(log.verify().ok, true);
});

test("audit: list filters combine and match nothing for unknown values", () => {
  const log = new OntologyAuditLog({ now: at });
  log.append(input());
  log.append(input({ actor: "user:b", objectId: "m2" }));
  log.append(input({ objectType: "Thread", objectId: "t1" }));
  assert.equal(log.list({ actor: "user:a" }).length, 2);
  assert.equal(log.list({ actor: "user:a", objectType: "Message" }).length, 1);
  assert.equal(log.list({ objectId: "m2" })[0].actor, "user:b");
  assert.equal(log.list({ objectId: "nope" }).length, 0);
});

test("verifyAuditChain flags reordered, removed, and edited entries", () => {
  const log = new OntologyAuditLog({ now: at });
  for (let i = 1; i <= 3; i++) log.append(input({ objectId: `m${i}` }));
  const [e1, e2, e3] = log.list();
  assert.deepEqual(verifyAuditChain([e1, e2, e3]), []);
  assert.ok(verifyAuditChain([e2, e1, e3]).length > 0);
  assert.ok(verifyAuditChain([e1, e3]).some((p) => /seq|prevHash/.test(p)));
  assert.ok(verifyAuditChain([e1, { ...e2, actor: "user:evil" }, e3]).some((p) => /hash does not match its contents/.test(p)));
});

test("audit: file mirror holds one JSON line per entry in order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ontology-audit-unit-"));
  try {
    const file = join(dir, "audit.jsonl");
    const log = new OntologyAuditLog({ now: at, file });
    const a = log.append(input());
    const b = log.append(input({ objectId: "m2" }));
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.hash), [a.hash, b.hash]);
    const reopened = new OntologyAuditLog({ file });
    reopened.append(input({ objectId: "m3" }));
    assert.equal(reopened.length, 3);
    assert.equal(new OntologyAuditLog({ file }).verify().ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("audit: opening a file with a tampered, non-JSON or non-object line is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ontology-audit-unit-"));
  try {
    const file = join(dir, "audit.jsonl");
    const log = new OntologyAuditLog({ now: at, file });
    log.append(input());
    log.append(input({ objectId: "m2" }));
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");

    const tampered = join(dir, "tampered.jsonl");
    const edited = { ...JSON.parse(lines[0]), actor: "user:evil" };
    await writeFile(tampered, [JSON.stringify(edited), lines[1]].join("\n") + "\n");
    assert.throws(() => new OntologyAuditLog({ file: tampered }), (e: Error) => e.name === "AuditChainError" && /broken/.test(e.message));

    const dropped = join(dir, "dropped.jsonl");
    await writeFile(dropped, lines[1] + "\n");
    assert.throws(() => new OntologyAuditLog({ file: dropped }), AuditChainError);

    const garbage = join(dir, "garbage.jsonl");
    await writeFile(garbage, lines[0] + "\n{not json\n");
    assert.throws(() => new OntologyAuditLog({ file: garbage }), /audit entry 2: line is not valid JSON/);

    const nonObject = join(dir, "array.jsonl");
    await writeFile(nonObject, "[1,2]\n");
    assert.throws(() => new OntologyAuditLog({ file: nonObject }), /audit entry 1: line is not a JSON object/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
