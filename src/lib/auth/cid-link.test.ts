import assert from "node:assert/strict";
import { test } from "node:test";
import { linksAnotherCumulusId } from "./cid-link.ts";

test("a user already linked to one Cumulus ID is never linked to another", () => {
  const first = { providerId: "cumulus-id", accountId: "cid_a" };
  assert.equal(linksAnotherCumulusId([], first), false, "a new user");
  assert.equal(linksAnotherCumulusId([first], { providerId: "cumulus-id-create", accountId: "cid_a" }), false, "same ID, create flow");
  assert.equal(linksAnotherCumulusId([first], { providerId: "cumulus-id", accountId: "cid_b" }), true);
  assert.equal(linksAnotherCumulusId([first], { providerId: "cumulus-id-create", accountId: "cid_b" }), true);
  assert.equal(linksAnotherCumulusId([{ providerId: "grok-gate", accountId: "x" }], { providerId: "cumulus-id", accountId: "cid_b" }), false);
  assert.equal(linksAnotherCumulusId([first], { providerId: "grok-gate", accountId: "x" }), false, "other providers are not judged here");
  assert.equal(linksAnotherCumulusId([{ providerId: "cumulus-idx", accountId: "cid_z" }], { providerId: "cumulus-id", accountId: "cid_b" }), false);
});
