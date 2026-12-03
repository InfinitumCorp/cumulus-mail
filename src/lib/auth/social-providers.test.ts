import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSocialProviders, socialSignInHint } from "./social-providers.ts";

test("only providers Cumulus ID lists are named, in a fixed order", () => {
  assert.deepEqual(parseSocialProviders(["apple", "google", "github"]), ["google", "apple"]);
  assert.deepEqual(parseSocialProviders({ providers: [{ id: "Google" }, { provider: "amazon" }] }), ["google"]);
  assert.deepEqual(parseSocialProviders(null), []);
  assert.deepEqual(parseSocialProviders({ nope: 1 }), []);
});

test("the hint names what is listed and nothing else", () => {
  assert.equal(socialSignInHint([]), null);
  assert.equal(socialSignInHint(["google"]), "Use your Cumulus ID, Google account");
  assert.equal(socialSignInHint(["google", "apple"]), "Use your Cumulus ID, Google or Apple account");
});

test("the real Cumulus ID answer (infinitum-nexus socialProvidersEnabled) is read", () => {
  const real = [{ id: "google", label: "Google" }, { id: "apple", label: "Apple" }, { id: "github", label: "GitHub" }];
  assert.deepEqual(parseSocialProviders(real), ["google", "apple"]);
});
