import test from "node:test";
import assert from "node:assert/strict";
import { OntologyPolicy, defaultMailPolicy, type Principal } from "./policy.ts";
import { OntologyRegistry } from "./registry.ts";

const msg = { id: "m1", mailboxId: "mb1", subject: "s", unread: true, snippet: "secret" };

test("policy: deny by default for no roles and unknown roles", () => {
  const p = defaultMailPolicy();
  const none: Principal = { id: "x", roles: [] };
  assert.deepEqual(p.checkAction(none, "mark_read", "Message", msg, ["unread"]).reasons, ["principal has no roles"]);
  const ghost: Principal = { id: "x", roles: ["ghost"] };
  const d = p.checkAction(ghost, "mark_read", "Message", msg, ["unread"]);
  assert.equal(d.allowed, false);
  assert.match(d.reasons[0], /not defined/);
});

test("policy: own-mailbox row scope and column write checks", () => {
  const p = defaultMailPolicy();
  const owner: Principal = { id: "o", roles: ["owner"], attributes: { mailboxIds: ["mb1"] } };
  assert.equal(p.checkAction(owner, "mark_read", "Message", msg, ["unread"]).allowed, true);
  assert.equal(p.checkAction(owner, "mark_read", "Message", { ...msg, mailboxId: "mb2" }, ["unread"]).allowed, false);
  const bad = p.checkAction(owner, "mark_read", "Message", msg, ["subject"]);
  assert.equal(bad.allowed, false);
  assert.match(bad.reasons[0], /may not write Message\.subject/);
  const agent: Principal = { id: "a", roles: ["agent"], attributes: { mailboxIds: ["mb1"] } };
  assert.equal(p.checkAction(agent, "move_to_folder", "Message", msg, ["folder"]).allowed, false);
});

test("policy: redact hides unreadable columns and invisible rows", () => {
  const p = defaultMailPolicy();
  const reg = new OntologyRegistry();
  reg.registerObjectType({
    name: "Message",
    primaryKey: "id",
    properties: { id: { type: "string" }, mailboxId: { type: "string" }, subject: { type: "string" }, unread: { type: "boolean" }, snippet: { type: "string" } },
  } as never);
  const agent: Principal = { id: "a", roles: ["agent"], attributes: { mailboxIds: ["mb1"] } };
  const red = p.redact(agent, reg, "Message", msg);
  assert.ok(red && !("snippet" in red) && red.id === "m1");
  assert.equal(p.redact(agent, reg, "Message", { ...msg, mailboxId: "mb9" }), null);
  assert.deepEqual(new OntologyPolicy({}).roleNames(), []);
});

test("policy: owner without mailboxIds attribute cannot act on any row", () => {
  const p = defaultMailPolicy();
  const owner: Principal = { id: "o", roles: ["owner"] };
  assert.equal(p.checkAction(owner, "mark_read", "Message", msg, ["unread"]).allowed, false);
});
