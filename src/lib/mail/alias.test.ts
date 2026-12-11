import assert from "node:assert/strict";
import { test } from "node:test";
import { aliasProblem, newAlias } from "./alias.ts";

const ME = "alex@cumuluscloud.app";
const D = "cumuluscloud.app";

test("aliases on the platform domain: Mail's random ones, or your name + a word (never a possible username)", () => {
  for (let i = 0; i < 20; i++) assert.equal(aliasProblem(newAlias(Math.random, D), ME, [], D), null);
  for (const ok of ["alex+shop", "alex+news.letters", "alex+a_b"]) assert.equal(aliasProblem(`${ok}@${D}`, ME, [], D), null, ok);
  assert.equal(aliasProblem(`ada_b+x@${D}`, "ada_b@cumuluscloud.app", [], D), null, "usernames with _ work");
  // Anything a username could be (someone's future address), system addresses, or malformed ones.
  for (const bad of ["bob", "security", "postmaster", "alexander", "alex.smith", "alex-jones", "alex+", "alex..x", "alex.x.", "north.quiet.12"]) {
    assert.match(aliasProblem(`${bad}@${D}`, ME, [], D) ?? "", /a plus and a word|isn't valid/, bad);
  }
});

test("aliases on other domains: only ones this mailbox verified", () => {
  assert.equal(aliasProblem("x@mine.example", ME, ["mine.example"], D), null);
  assert.match(aliasProblem("x@someone-else.example", ME, ["mine.example"], D) ?? "", /verify/);
});

test("saving a mailbox refuses a new alias that takes a system address or a possible username; valid ones save", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox, writeSnapshot } = await import("./mailbox.ts");
  const harness = await createHarness();
  try {
    const { db, storageFor } = harness;
    const ada = profile("al-ada", "ada.al@cumuluscloud.app", "Ada");
    await openMailbox(db, "al-ada", ada);
    const base = { me: ada, messages: [], briefs: {}, tasks: [], contacts: [], signature: "", rules: [] };
    for (const bad of ["security@cumuluscloud.app", "bob@cumuluscloud.app", "ada.al.smith@cumuluscloud.app", "x@not-verified.example"]) {
      await assert.rejects(writeSnapshot(db, storageFor, "al-ada", { ...base, aliases: [bad] }), /plus and a word|verify/, bad);
    }
    const saved = await writeSnapshot(db, storageFor, "al-ada", { ...base, aliases: ["ada.al+shop@cumuluscloud.app"] });
    assert.deepEqual(saved.aliases, ["ada.al+shop@cumuluscloud.app"]);
  } finally {
    await harness.close();
  }
});

test("a backup restore applies the same rule: no system addresses or other people's names come in", async () => {
  const { allowedAliases } = await import("./alias.ts");
  assert.deepEqual(allowedAliases(["security@cumuluscloud.app", "alex+old@cumuluscloud.app", "kept.one@cumuluscloud.app"], ["kept.one@cumuluscloud.app"], ME, [], D),
    ["alex+old@cumuluscloud.app", "kept.one@cumuluscloud.app"], "valid new ones and ones the mailbox already had");
});

test("a mailbox's own address beats another mailbox's route for it (a name taken before its Cumulus ID existed)", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox, writeSnapshot } = await import("./mailbox.ts");
  const { readSnapshot } = await import("./records.ts");
  const { findTenantByAddress, publishAddress } = await import("./directory.ts");
  const harness = await createHarness();
  try {
    const { db, storageFor } = harness;
    await openMailbox(db, "sq-mallory", profile("sq-mallory", "mallory@cumuluscloud.app", "M"));
    // The rule refuses bob@ as an alias now; a route like this could only come from before it.
    await publishAddress(db, "sq-mallory", "bob@cumuluscloud.app");
    const { addressBlind } = await import("./directory.ts");
    const { sealText } = await import("./field-crypto.ts");
    await db.query(`insert into cumulus_mail.aliases (tenant_id, address, address_bidx) values ($1, $2, $3)`, ["sq-mallory", sealText("sq-mallory", "bob@cumuluscloud.app"), addressBlind("sq-mallory", "bob@cumuluscloud.app")]);
    assert.equal(await findTenantByAddress(db, "bob@cumuluscloud.app"), "sq-mallory");
    // Bob's mailbox is made (account.created, or his first sign-in): the address is his.
    await openMailbox(db, "sq-bob", profile("sq-bob", "bob@cumuluscloud.app", "Bob"));
    assert.equal(await findTenantByAddress(db, "bob@cumuluscloud.app"), "sq-bob");
    // The squatter's alias row goes too, so no later save of theirs can publish it again.
    const held = await db.query(`select 1 from cumulus_mail.aliases where tenant_id = 'sq-mallory'`);
    assert.equal(held.length, 0);
    // Saves on either side don't hand it back.
    await writeSnapshot(db, storageFor, "sq-mallory", { ...(await readSnapshot(db, "sq-mallory")), signature: "m" });
    await writeSnapshot(db, storageFor, "sq-bob", { ...(await readSnapshot(db, "sq-bob")), signature: "b" });
    assert.equal(await findTenantByAddress(db, "bob@cumuluscloud.app"), "sq-bob");
  } finally {
    await harness.close();
  }
});

test("a real person named alex gets an ordinary mailbox: no demo directory shadowing security@ and others", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox } = await import("./mailbox.ts");
  const { findTenantByAddress } = await import("./directory.ts");
  const harness = await createHarness();
  try {
    await openMailbox(harness.db, "real-alex", profile("real-alex", "alex@cumuluscloud.app", "Alex"));
    assert.equal(await findTenantByAddress(harness.db, "alex@cumuluscloud.app"), "real-alex");
    for (const demo of ["security@cumuluscloud.app", "press@cumuluscloud.app", "leah@cumuluscloud.app"]) {
      assert.equal(await findTenantByAddress(harness.db, demo), null, demo);
    }
  } finally {
    await harness.close();
  }
});

test("a save asking for thousands of addresses is refused before any directory lookup; an import stops at the plan limit", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox, checkedAliases } = await import("./mailbox.ts");
  const { readSnapshot } = await import("./records.ts");
  const harness = await createHarness();
  try {
    const { db } = harness;
    await openMailbox(db, "al-many", profile("al-many", "many.al@cumuluscloud.app", "Many"));
    const current = await readSnapshot(db, "al-many");
    const allowed = current.me.limits!.aliases;
    const requested = Array.from({ length: 5000 }, (_, i) => `many.al+t${i}@cumuluscloud.app`);
    let lookups = 0;
    const counting = {
      query: (text: string, params?: unknown[]) => {
        if (/address_routes/.test(text)) lookups += 1;
        return db.query(text, params);
      },
    };
    await assert.rejects(checkedAliases(counting as never, "al-many", current, requested), /up to \d+ addresses/);
    assert.equal(lookups, 0, "refused before looking anything up");
    const imported = await checkedAliases(counting as never, "al-many", current, requested, "skip");
    assert.deepEqual(imported, requested.slice(0, allowed));
    assert.ok(lookups <= allowed * 3, `import looked up ${lookups} times for ${allowed} allowed`);
    // Within the limit nothing changes.
    assert.deepEqual(await checkedAliases(db, "al-many", current, requested.slice(0, allowed)), requested.slice(0, allowed));
  } finally {
    await harness.close();
  }
});

test("opening a mailbox scans the domain's routes once per 10 minutes, not on every request; a missing own route is put back at once", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox } = await import("./mailbox.ts");
  const { findTenantByAddress, keepOwnAddress, OWN_ADDRESS_RECHECK_MS } = await import("./directory.ts");
  const harness = await createHarness();
  try {
    const { db } = harness;
    await openMailbox(db, "ko-kim", profile("ko-kim", "kim.ko@cumuluscloud.app", "Kim"));
    let scans = 0;
    const counting = {
      query: (text: string, params?: unknown[]) => {
        if (/from cumulus_mail\.address_routes where domain = \$1 and tenant_id <> \$2/.test(text)) scans += 1;
        return db.query(text, params);
      },
    };
    const now = Date.now();
    for (let i = 0; i < 5; i++) await keepOwnAddress(counting as never, "ko-kim", "kim.ko@cumuluscloud.app", now + i);
    assert.equal(scans, 0, "claimed moments ago and the own route is there");
    await keepOwnAddress(counting as never, "ko-kim", "kim.ko@cumuluscloud.app", now + OWN_ADDRESS_RECHECK_MS + 1);
    assert.equal(scans, 1, "checked again after the interval");
    // Its own route gone (say a repair): the next open restores it without waiting.
    await db.query(`delete from cumulus_mail.address_routes where tenant_id = 'ko-kim'`);
    await keepOwnAddress(counting as never, "ko-kim", "kim.ko@cumuluscloud.app", now + OWN_ADDRESS_RECHECK_MS + 2);
    assert.equal(scans, 2);
    assert.equal(await findTenantByAddress(db, "kim.ko@cumuluscloud.app"), "ko-kim");
  } finally {
    await harness.close();
  }
});

test("the name+tag form needs your own address on the platform domain (no claiming someone else's plus addresses)", () => {
  assert.match(aliasProblem(`bob+x@${D}`, "bob@gmail.example", [], D) ?? "", /a plus and a word/);
  assert.match(aliasProblem(`alex+x@${D}`, "alex@evil.example", [], D) ?? "", /a plus and a word/);
  assert.equal(aliasProblem(`alex+x@${D}`, ME, [], D), null);
  // Mail's random aliases stay open to everyone.
  assert.equal(aliasProblem(`north.quiet.1234@${D}`, "bob@gmail.example", [], D), null);
});
