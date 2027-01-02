import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalOntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { OntologyAuditLog, AuditChainError, AUDIT_GENESIS_HASH, verifyAuditChain, auditEntryHash } from "./audit.ts";
import { defaultMailPolicy, type Principal } from "./policy.ts";
import { ActionExecutor, mailActionTypes } from "./actions.ts";

const fixedNow = () => new Date("2026-12-20T12:00:00Z");

const owner: Principal = { id: "user:alice", roles: ["owner"], attributes: { mailboxIds: ["mb1"] } };
const agent: Principal = { id: "agent:triage", roles: ["agent"], attributes: { mailboxIds: ["mb1"] } };
const stranger: Principal = { id: "user:mallory", roles: ["owner"], attributes: { mailboxIds: ["mb2"] } };

function setup(auditFile?: string) {
  const store = new OntologyStore(globalOntologyRegistry, { now: fixedNow });
  store.upsertObject("Mailbox", { id: "mb1", email: "a@example.test" });
  store.upsertObject("Mailbox", { id: "mb2", email: "b@example.test" });
  store.upsertObject("Message", { id: "m1", threadId: "t1", mailboxId: "mb1", unread: true, folder: "inbox", direction: "inbound" });
  store.upsertObject("Message", { id: "q1", threadId: "t2", mailboxId: "mb1", unread: true, folder: "quarantine" });
  store.upsertObject("Message", { id: "o1", threadId: "t3", mailboxId: "mb1", unread: false, folder: "sent", direction: "outbound", deliveryStatus: "sending" });
  store.upsertObject("Label", { id: "l1", mailboxId: "mb1", name: "Work" });
  store.upsertObject("Label", { id: "l2", mailboxId: "mb2", name: "Other" });
  const audit = new OntologyAuditLog({ now: fixedNow, file: auditFile });
  const exec = new ActionExecutor({ store, policy: defaultMailPolicy(), audit });
  for (const a of mailActionTypes()) exec.register(a);
  return { store, audit, exec };
}

test("actions: registration refuses unknown types, undeclared columns, primary keys and duplicates", () => {
  const { exec } = setup();
  const base = { description: "x", parameters: {}, plan: () => [] };
  assert.throws(() => exec.register({ ...base, name: "x1", objectType: "Nope", writes: [] }), /not registered/);
  assert.throws(() => exec.register({ ...base, name: "x2", objectType: "Message", writes: ["nope"] }), /no property/);
  assert.throws(() => exec.register({ ...base, name: "x3", objectType: "Message", writes: ["id"] }), /primary key/);
  assert.throws(() => exec.register({ ...base, name: "x4", objectType: "Message", writes: ["link:Mailbox-has-Label"] }), /not a link type/);
  assert.throws(() => exec.register({ ...mailActionTypes()[0] }), /already registered/);
});

test("actions: descriptors expose a JSON-schema input for agents", () => {
  const { exec } = setup();
  const d = exec.descriptors();
  assert.deepEqual(d.map((x) => x.name).sort(), ["apply_label", "mark_read", "move_to_folder"]);
  const move = d.find((x) => x.name === "move_to_folder")!;
  assert.deepEqual(move.inputSchema.required, ["objectId", "folder"]);
  assert.deepEqual(move.inputSchema.properties.folder.enum, ["inbox", "archive", "trash"]);
  assert.equal(move.inputSchema.additionalProperties, false);
});

test("actions: typed parameter validation refuses unknown, missing, wrong-type and out-of-enum params", () => {
  const { exec, store } = setup();
  const r1 = exec.execute({ action: "move_to_folder", objectId: "m1", principal: owner, params: { folder: "spam" } });
  assert.equal(r1.outcome, "invalid");
  assert.match(r1.reasons.join(), /one of inbox, archive, trash/);
  const r2 = exec.execute({ action: "move_to_folder", objectId: "m1", principal: owner, params: {} });
  assert.match(r2.reasons.join(), /'folder' is required/);
  const r3 = exec.execute({ action: "mark_read", objectId: "m1", principal: owner, params: { read: "yes" } });
  assert.match(r3.reasons.join(), /must be a boolean/);
  const r4 = exec.execute({ action: "mark_read", objectId: "m1", principal: owner, params: { read: true, sneaky: 1 } });
  assert.match(r4.reasons.join(), /unknown parameter 'sneaky'/);
  const r5 = exec.execute({ action: "send_mail", objectId: "m1", principal: owner });
  assert.match(r5.reasons.join(), /not registered/);
  const r6 = exec.execute({ action: "mark_read", objectId: "missing", principal: owner });
  assert.match(r6.reasons.join(), /does not exist/);
  for (const r of [r1, r2, r3, r4, r5, r6]) assert.equal(r.ok, false);
  assert.equal(store.getObject("Message", "m1")!.unread, true);
  assert.equal(store.getObject("Message", "m1")!.folder, "inbox");
});

test("actions: policy denies other mailboxes (row), ungranted actions (RBAC) and unknown roles", () => {
  const { exec, store } = setup();
  const row = exec.execute({ action: "mark_read", objectId: "m1", principal: stranger });
  assert.equal(row.outcome, "denied");
  assert.match(row.reasons.join(), /mailbox 'mb1' is not one of/);
  const rbac = exec.execute({ action: "move_to_folder", objectId: "m1", principal: agent, params: { folder: "trash" } });
  assert.equal(rbac.outcome, "denied");
  assert.match(rbac.reasons.join(), /does not grant action 'move_to_folder'/);
  const unknown = exec.execute({ action: "mark_read", objectId: "m1", principal: { id: "x", roles: ["root"] } });
  assert.equal(unknown.outcome, "denied");
  const none = exec.execute({ action: "mark_read", objectId: "m1", principal: { id: "x", roles: [] } });
  assert.equal(none.outcome, "denied");
  assert.equal(store.getObject("Message", "m1")!.unread, true);
  assert.equal(store.getObject("Message", "m1")!.folder, "inbox");
});

test("actions: column-level policy denies writes outside the role's writable columns", () => {
  const { store, audit } = setup();
  const exec = new ActionExecutor({ store, policy: defaultMailPolicy(), audit });
  exec.register({
    name: "mark_read", description: "agent-permitted name, but writes folder too", objectType: "Message",
    parameters: {}, writes: ["unread", "folder"],
    plan: (ctx) => [{ kind: "set_property", objectType: "Message", objectId: ctx.objectId, property: "folder", after: "trash" }],
  });
  const r = exec.execute({ action: "mark_read", objectId: "m1", principal: agent });
  assert.equal(r.outcome, "denied");
  assert.match(r.reasons.join(), /may not write Message\.folder/);
  assert.equal(store.getObject("Message", "m1")!.folder, "inbox");
});

test("actions: preconditions block quarantine moves, in-flight sends and cross-mailbox labels", () => {
  const { exec, store } = setup();
  assert.match(exec.execute({ action: "move_to_folder", objectId: "q1", principal: owner, params: { folder: "inbox" } }).reasons.join(), /quarantine review/);
  const o = exec.execute({ action: "move_to_folder", objectId: "o1", principal: owner, params: { folder: "trash" } });
  assert.equal(o.outcome, "precondition_failed");
  assert.match(o.reasons.join(), /still being sent \(sending\)/);
  assert.match(exec.execute({ action: "apply_label", objectId: "m1", principal: owner, params: { labelId: "l2" } }).reasons.join(), /different mailbox/);
  assert.match(exec.execute({ action: "apply_label", objectId: "m1", principal: owner, params: { labelId: "zz" } }).reasons.join(), /does not exist/);
  assert.equal(store.getObject("Message", "q1")!.folder, "quarantine");
  assert.equal(store.getObject("Message", "o1")!.folder, "sent");
  assert.equal(store.listLinks("Message-has-Label").length, 0);
});

test("actions: dry-run returns the planned change and commits nothing", () => {
  const { exec, store, audit } = setup();
  const dry = exec.execute({ action: "move_to_folder", objectId: "m1", principal: owner, params: { folder: "archive" }, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.outcome, "dry_run");
  assert.deepEqual(dry.changes, [{ kind: "set_property", objectType: "Message", objectId: "m1", property: "folder", before: "inbox", after: "archive" }]);
  const dryLabel = exec.execute({ action: "apply_label", objectId: "m1", principal: agent, params: { labelId: "l1" }, dryRun: true });
  assert.equal(dryLabel.changes[0].kind, "add_link");
  assert.equal(store.getObject("Message", "m1")!.folder, "inbox");
  assert.equal(store.listLinks("Message-has-Label").length, 0);
  assert.deepEqual(audit.list().map((e) => e.outcome), ["dry_run", "dry_run"]);
});

test("actions: commit applies changes; repeating is a no-op with no changes", () => {
  const { exec, store } = setup();
  const r = exec.execute({ action: "mark_read", objectId: "m1", principal: agent });
  assert.equal(r.outcome, "committed");
  assert.equal(store.getObject("Message", "m1")!.unread, false);
  assert.deepEqual(exec.execute({ action: "mark_read", objectId: "m1", principal: agent }).changes, []);
  assert.equal(exec.execute({ action: "mark_read", objectId: "m1", principal: owner, params: { read: false } }).outcome, "committed");
  assert.equal(store.getObject("Message", "m1")!.unread, true);
  assert.equal(exec.execute({ action: "apply_label", objectId: "m1", principal: agent, params: { labelId: "l1" } }).outcome, "committed");
  assert.deepEqual(store.listLinks("Message-has-Label").map((l) => [l.sourceId, l.targetId]), [["m1", "l1"]]);
  assert.deepEqual(exec.execute({ action: "apply_label", objectId: "m1", principal: agent, params: { labelId: "l1" } }).changes, []);
  assert.equal(exec.execute({ action: "move_to_folder", objectId: "m1", principal: owner, params: { folder: "archive" } }).outcome, "committed");
  assert.equal(store.getObject("Message", "m1")!.folder, "archive");
});

test("actions: a plan that touches another object or leaves an invalid record is refused", () => {
  const { store, audit } = setup();
  const exec = new ActionExecutor({ store, policy: defaultMailPolicy(), audit });
  exec.register({
    name: "mark_read", description: "bad plan", objectType: "Message", parameters: {}, writes: ["unread"],
    plan: () => [{ kind: "set_property", objectType: "Message", objectId: "q1", property: "unread", after: false }],
  });
  exec.register({
    name: "apply_label", description: "bad type", objectType: "Message", parameters: {}, writes: ["unread"],
    plan: (ctx) => [{ kind: "set_property", objectType: "Message", objectId: ctx.objectId, property: "unread", after: "no" }],
  });
  assert.match(exec.execute({ action: "mark_read", objectId: "m1", principal: owner }).reasons.join(), /not the action's object/);
  const bad = exec.execute({ action: "apply_label", objectId: "m1", principal: owner });
  assert.equal(bad.outcome, "error");
  assert.match(bad.reasons.join(), /expected type 'boolean'/);
  assert.equal(store.getObject("Message", "q1")!.unread, true);
  assert.equal(store.getObject("Message", "m1")!.unread, true);
});

test("audit: every attempt is chained; entries are immutable copies and tampering is detected", () => {
  const { exec, audit } = setup();
  exec.execute({ action: "mark_read", objectId: "m1", principal: stranger });
  exec.execute({ action: "mark_read", objectId: "m1", principal: owner, dryRun: true });
  exec.execute({ action: "mark_read", objectId: "m1", principal: owner });
  const entries = audit.list();
  assert.deepEqual(entries.map((e) => [e.seq, e.outcome, e.actor]), [[1, "denied", "user:mallory"], [2, "dry_run", "user:alice"], [3, "committed", "user:alice"]]);
  assert.equal(entries[0].prevHash, AUDIT_GENESIS_HASH);
  assert.equal(entries[1].prevHash, entries[0].hash);
  assert.equal(entries[2].prevHash, entries[1].hash);
  assert.deepEqual(audit.verify(), { ok: true, problems: [] });
  entries[2].outcome = "denied";
  entries[2].changes.length = 0;
  assert.equal(audit.list()[2].outcome, "committed");
  assert.equal(audit.list()[2].changes.length, 1);
  assert.equal((audit as unknown as { append?: unknown; update?: unknown; delete?: unknown }).update, undefined);
  assert.equal(audit.list({ actor: "user:mallory" }).length, 1);
});

test("audit: the JSON-lines file reloads and verifies; an edited or removed line refuses to open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ontology-audit-"));
  try {
    const file = join(dir, "audit.jsonl");
    const first = setup(file);
    first.exec.execute({ action: "mark_read", objectId: "m1", principal: owner });
    first.exec.execute({ action: "apply_label", objectId: "m1", principal: owner, params: { labelId: "l1" } });
    first.exec.execute({ action: "move_to_folder", objectId: "m1", principal: owner, params: { folder: "trash" } });
    const reopened = new OntologyAuditLog({ file, now: fixedNow });
    assert.equal(reopened.length, 3);
    assert.equal(reopened.headHash, first.audit.headHash);
    reopened.append({ actor: "a", action: "mark_read", objectType: "Message", objectId: "m1", params: {}, outcome: "dry_run", changes: [] });
    assert.equal(new OntologyAuditLog({ file }).verify().ok, true);

    const lines = (await readFile(file, "utf8")).trim().split("\n");
    const edited = lines.map((l, i) => (i === 1 ? l.replace('"committed"', '"denied"') : l));
    await writeFile(file, edited.join("\n") + "\n");
    assert.throws(() => new OntologyAuditLog({ file }), AuditChainError);
    await writeFile(file, [lines[0], lines[2], lines[3]].join("\n") + "\n");
    assert.throws(() => new OntologyAuditLog({ file }), /prevHash|seq/);
    await writeFile(file, lines.join("\n") + "\nnot json\n");
    assert.throws(() => new OntologyAuditLog({ file }), /not valid JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("policy: reads are redacted per role; other mailboxes are invisible", () => {
  const { store } = setup();
  store.upsertObject("Message", { id: "m9", threadId: "t9", mailboxId: "mb1", unread: true, snippet: "secret body" });
  const policy = defaultMailPolicy();
  const msg = store.getObject("Message", "m9")!;
  assert.equal(policy.redact(owner, globalOntologyRegistry, "Message", msg)!.snippet, "secret body");
  const forAgent = policy.redact(agent, globalOntologyRegistry, "Message", msg)!;
  assert.equal(forAgent.snippet, undefined);
  assert.equal(forAgent.id, "m9");
  assert.equal(policy.redact(stranger, globalOntologyRegistry, "Message", msg), null);
  const admin: Principal = { id: "root", roles: ["admin"] };
  assert.equal(policy.redact(admin, globalOntologyRegistry, "Message", msg)!.snippet, "secret body");
  assert.equal(policy.checkAction(admin, "move_to_folder", "Message", msg, ["folder"]).allowed, true);
});

test("verifyAuditChain: reordered, removed, re-sequenced and forged entries are all reported", () => {
  const { exec, audit } = setup();
  exec.execute({ action: "mark_read", objectId: "m1", principal: owner, dryRun: true });
  exec.execute({ action: "mark_read", objectId: "m1", principal: owner });
  exec.execute({ action: "mark_read", objectId: "m1", principal: stranger });
  const entries = audit.list();
  assert.deepEqual(verifyAuditChain(entries), []);
  assert.ok(verifyAuditChain([entries[1], entries[0], entries[2]]).length > 0);
  assert.ok(verifyAuditChain([entries[0], entries[2]]).length > 0);
  assert.ok(verifyAuditChain([entries[1], entries[2]]).some((p) => p.includes("prevHash")));
  const forged = { ...entries[2], outcome: "committed" as const };
  assert.ok(verifyAuditChain([entries[0], entries[1], forged]).some((p) => p.includes("hash does not match")));
  // A forger who recomputes the hash still breaks the link if they rewrite a middle entry.
  const { hash: _h, ...rest } = { ...entries[1], actor: "user:eve" };
  const rehashed = { ...rest, hash: auditEntryHash(rest) };
  assert.ok(verifyAuditChain([entries[0], rehashed, entries[2]]).some((p) => p.includes("entry 3") && p.includes("prevHash")));
});

test("actions: unknown action or missing object is refused without changes and the chain still verifies", () => {
  const { exec, store, audit } = setup();
  const before = store.getObject("Message", "m1")!.folder;
  let unknown: ReturnType<typeof exec.execute> | undefined;
  try {
    unknown = exec.execute({ action: "send_mail", objectId: "m1", principal: owner, params: {} });
  } catch (error) {
    assert.ok(error instanceof Error);
  }
  if (unknown) assert.equal(unknown.ok, false);
  const missing = exec.execute({ action: "mark_read", objectId: "nope", principal: owner });
  assert.equal(missing.ok, false);
  assert.equal(store.getObject("Message", "m1")!.folder, before);
  assert.deepEqual(verifyAuditChain(audit.list()), []);
});

test("actions: registration refuses invalid action/parameter names and enums on non-strings", () => {
  const { exec } = setup();
  const base = { description: "x", objectType: "Message", writes: [] as string[], plan: () => [] };
  assert.throws(() => exec.register({ ...base, name: "bad name", parameters: {} }), /is invalid/);
  assert.throws(() => exec.register({ ...base, name: "ok1", parameters: { "bad-param": { type: "string" } } } as never), /parameter name/);
  assert.throws(
    () => exec.register({ ...base, name: "ok2", parameters: { n: { type: "number", enum: ["a"] } } } as never),
    /enum only applies/,
  );
});

test("actions: validateParams rejects unknown, non-object and wrongly typed params", () => {
  const { exec } = setup();
  const def = mailActionTypes().find((a) => a.name === "apply_label")!;
  assert.deepEqual(exec.validateParams(def, [1]).errors, ["params must be an object"]);
  assert.deepEqual(exec.validateParams(def, null).errors, ["params must be an object"]);
  const unknown = exec.validateParams(def, { bogus: 1 });
  assert.ok(unknown.errors.includes("unknown parameter 'bogus'"));
  const wrongType = exec.validateParams(def, { labelId: 42 });
  assert.ok(wrongType.errors.some((e) => /must be a string/.test(e)));
});

test("actions: mark_read dry-run leaves the message unread and only appends an audit entry", () => {
  const { exec, store, audit } = setup();
  const dry = exec.execute({ action: "mark_read", objectId: "m1", principal: owner, dryRun: true });
  assert.equal(dry.outcome, "dry_run");
  assert.equal(store.getObject("Message", "m1")!.unread, true);
  assert.equal(audit.list().length, 1);
  assert.equal(audit.list()[0].outcome, "dry_run");
});

test("actions: unknown action or missing object is refused and does not mutate state", () => {
  const { exec, store } = setup();
  const noAction = exec.execute({ action: "nope", objectId: "m1", principal: owner });
  assert.notEqual(noAction.outcome, "committed");
  const noObject = exec.execute({ action: "mark_read", objectId: "ghost", principal: owner });
  assert.notEqual(noObject.outcome, "committed");
  assert.equal(store.getObject("Message", "m1")!.unread, true);
});

test("actions: a policy-denied commit by another mailbox's principal changes nothing but is audited", () => {
  const { exec, store, audit } = setup();
  const r = exec.execute({ action: "move_to_folder", objectId: "m1", principal: stranger, params: { folder: "trash" } });
  assert.equal(r.ok, false);
  assert.notEqual(r.outcome, "committed");
  assert.equal(store.getObject("Message", "m1")!.folder, "inbox");
  assert.equal(audit.list().length, 1);
  assert.equal(audit.list()[0].outcome, r.outcome);
  assert.deepEqual(verifyAuditChain(audit.list()), []);
});

test("actions: a __proto__ params key is refused and pollutes nothing", () => {
  const { exec, store } = setup();
  const params = JSON.parse('{"read":true,"__proto__":{"polluted":true}}');
  const r = exec.execute({ action: "mark_read", objectId: "m1", principal: owner, params });
  assert.equal(r.ok, false);
  assert.equal(r.outcome, "invalid");
  assert.match(r.reasons.join(), /unknown parameter '__proto__'/);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(store.getObject("Message", "m1")!.unread, true);
});
