import assert from "node:assert/strict";
import { test } from "node:test";
import { globalOntologyRegistry } from "./registry.ts";
import { defaultMailPolicy, type Principal } from "./policy.ts";

const msg = { id: "m1", mailboxId: "mb1", subject: "s", snippet: "secret" };

test("policy: role names matching Object.prototype members grant nothing and never throw", () => {
  const policy = defaultMailPolicy();
  for (const role of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const p: Principal = { id: "u", roles: [role], attributes: { mailboxIds: ["mb1"] } };
    const d = policy.checkAction(p, "mark_read", "Message", msg, ["unread"]);
    assert.equal(d.allowed, false);
    assert.match(d.reasons[0], /is not defined/);
    assert.equal(policy.redact(p, globalOntologyRegistry, "Message", msg), null);
  }
});

const owner: Principal = { id: "o", roles: ["owner"], attributes: { mailboxIds: ["mb1"] } };

test("policy: no roles is denied", () => {
  const d = defaultMailPolicy().checkAction({ id: "x", roles: [] }, "mark_read", "Message", msg, []);
  assert.deepEqual(d, { allowed: false, reasons: ["principal has no roles"] });
});

test("policy: owner may act on own mailbox but not another, and cannot write unlisted columns", () => {
  const policy = defaultMailPolicy();
  assert.equal(policy.checkAction(owner, "mark_read", "Message", msg, ["unread"]).allowed, true);
  const other = policy.checkAction(owner, "mark_read", "Message", { ...msg, mailboxId: "mb2" }, ["unread"]);
  assert.equal(other.allowed, false);
  assert.match(other.reasons[0], /not one of the principal's mailboxes/);
  const col = policy.checkAction(owner, "mark_read", "Message", msg, ["subject"]);
  assert.equal(col.allowed, false);
  assert.match(col.reasons[0], /may not write Message\.subject/);
  assert.match(policy.checkAction(owner, "delete", "Message", msg, []).reasons[0], /does not grant action 'delete'/);
});

test("policy: own-mailbox scope needs a string mailboxId, and Mailbox rows are scoped by id", () => {
  const policy = defaultMailPolicy();
  const noBox = policy.checkAction(owner, "mark_read", "Message", { id: "m2" }, ["unread"]);
  assert.match(noBox.reasons[0], /needs an object with a mailboxId/);
  assert.equal(policy.redact(owner, globalOntologyRegistry, "Mailbox", { id: "mb1", email: "a@b" })?.id, "mb1");
  assert.equal(policy.redact(owner, globalOntologyRegistry, "Mailbox", { id: "mb9", email: "a@b" }), null);
});

test("policy: agent is limited to mark_read/apply_label and redacted from snippets; admin may do anything", () => {
  const policy = defaultMailPolicy();
  const agent: Principal = { id: "a", roles: ["agent"], attributes: { mailboxIds: ["mb1"] } };
  assert.equal(policy.checkAction(agent, "move_to_folder", "Message", msg, ["folder"]).allowed, false);
  const red = policy.redact(agent, globalOntologyRegistry, "Message", msg);
  assert.ok(red);
  assert.equal("snippet" in red, false);
  assert.equal(red.subject, "s");
  const admin: Principal = { id: "ad", roles: ["admin"] };
  assert.equal(policy.checkAction(admin, "anything", "Message", { ...msg, mailboxId: "zzz" }, ["subject"]).allowed, true);
  assert.equal(policy.redact(admin, globalOntologyRegistry, "Message", msg)?.snippet, "secret");
});

test("policy: a later role can allow what an earlier role denied", () => {
  const policy = defaultMailPolicy();
  const p: Principal = { id: "m", roles: ["agent", "owner"], attributes: { mailboxIds: ["mb1"] } };
  assert.equal(policy.checkAction(p, "move_to_folder", "Message", msg, ["folder"]).allowed, true);
});

test("policy: malformed runtime grants/attributes never substring-match", async () => {
  const bad = { id: "b", roles: ["owner"], attributes: { mailboxIds: "mb10" } } as unknown as Principal;
  const d = defaultMailPolicy().checkAction(bad, "mark_read", "Message", msg, ["unread"]);
  assert.equal(d.allowed, false);
  assert.match(d.reasons[0], /not one of the principal's mailboxes/);
  const { OntologyPolicy } = await import("./policy.ts");
  const loose = new OntologyPolicy({ r: { actions: "mark_read_all" as never, rowScope: "all", columns: { Message: { write: "unread" as never } } } });
  const p: Principal = { id: "r", roles: ["r"] };
  assert.equal(loose.checkAction(p, "mark_read", "Message", msg, ["unread"]).allowed, false);
});

test("policy: redact hides rows outside the principal's mailboxes and unions readable columns across roles", () => {
  const policy = defaultMailPolicy();
  const agent: Principal = { id: "a", roles: ["agent"], attributes: { mailboxIds: ["mb1"] } };
  assert.equal(policy.redact(agent, globalOntologyRegistry, "Message", { ...msg, mailboxId: "mb2" }), null);
  const both: Principal = { id: "b", roles: ["agent", "owner"], attributes: { mailboxIds: ["mb1"] } };
  assert.equal(policy.redact(both, globalOntologyRegistry, "Message", msg)?.snippet, "secret");
  assert.equal(policy.redact(agent, globalOntologyRegistry, "NoSuchType", msg), null);
});

test("policy: object type names matching Object.prototype members grant no write or read access", () => {
  const policy = defaultMailPolicy();
  for (const type of ["constructor", "__proto__", "toString"]) {
    const d = policy.checkAction(owner, "mark_read", type, msg, ["unread"]);
    assert.equal(d.allowed, false);
    assert.equal(policy.redact(owner, globalOntologyRegistry, type, msg), null);
  }
});

test("policy: an action that writes no columns is allowed only when the role grants it and the row is in scope", () => {
  const policy = defaultMailPolicy();
  assert.equal(policy.checkAction(owner, "mark_read", "Message", msg, []).allowed, true);
  assert.equal(policy.checkAction(owner, "mark_read", "Message", { ...msg, mailboxId: "mb2" }, []).allowed, false);
});
