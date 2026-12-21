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
