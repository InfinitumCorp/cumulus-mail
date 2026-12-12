import assert from "node:assert/strict";
import { test } from "node:test";
import { ownershipTxt } from "./domain-ownership.ts";

test("the domain TXT record is bound to the mailbox: another mailbox can't verify with the same published record", () => {
  const a = ownershipTxt("tenant-a", "acme.example"), b = ownershipTxt("tenant-b", "acme.example");
  assert.equal(a.name, "_cumulus-mail.acme.example");
  assert.match(a.value, /^cumulus-mail-verify=[0-9a-f]{32}$/);
  assert.notEqual(a.value, b.value);
  assert.equal(ownershipTxt("tenant-a", "ACME.example").value, a.value, "stable and case-insensitive");
});

test("stored settings: client-sent TXT values are replaced; a domain verified under the old shared record is checked again", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox } = await import("./mailbox.ts");
  const { readSettings, writeSettings } = await import("./records.ts");
  const { sealText } = await import("./field-crypto.ts");
  const harness = await createHarness();
  try {
    const { db } = harness;
    await openMailbox(db, "own-a", profile("own-a", "own.a@cumuluscloud.app", "A"));
    const base = await readSettings(db, "own-a");
    // Old-style row: verified with the shared value everyone used.
    const legacy = { ...base, domains: [{ domain: "acme.example", catchAll: false, verified: true, txtName: "_cumulus-mail.acme.example", txtValue: "cumulus-mail-verify=cumuluscloud.app" }] };
    await db.query(`update cumulus_mail.mailboxes set settings_enc = $2 where tenant_id = $1`, ["own-a", sealText("own-a", JSON.stringify(legacy))]);
    const read = await readSettings(db, "own-a");
    assert.equal(read.domains[0]?.verified, false, "checked again under its own record");
    assert.equal(read.domains[0]?.txtValue, ownershipTxt("own-a", "acme.example").value);
    // The server's check then marks it verified: it stays verified, bound to this mailbox.
    await writeSettings(db, "own-a", { ...read, domains: [{ ...read.domains[0]!, verified: true, txtValue: "forged" }] });
    const after = await readSettings(db, "own-a");
    assert.equal(after.domains[0]?.verified, true);
    assert.equal(after.domains[0]?.txtValue, ownershipTxt("own-a", "acme.example").value, "a client-sent value never sticks");
  } finally {
    await harness.close();
  }
});

test("an alias on a custom domain routes only while the mailbox has that domain verified", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox, writeSnapshot } = await import("./mailbox.ts");
  const { readSettings, writeSettings, readSnapshot, routedAddresses } = await import("./records.ts");
  const { findTenantByAddress, replaceRoutedAddresses } = await import("./directory.ts");
  const harness = await createHarness();
  try {
    const { db, storageFor } = harness;
    await openMailbox(db, "rt-a", profile("rt-a", "rt.a@cumuluscloud.app", "A"));
    const settings = await readSettings(db, "rt-a");
    const domain = { domain: "acme.example", catchAll: true, verified: true, txtName: "_cumulus-mail.acme.example", txtValue: "" };
    await writeSettings(db, "rt-a", { ...settings, domains: [domain] });
    const snap = await readSnapshot(db, "rt-a");
    await writeSnapshot(db, storageFor, "rt-a", { ...snap, aliases: ["sales@acme.example", "rt.a+shop@cumuluscloud.app"] });
    assert.equal(await findTenantByAddress(db, "sales@acme.example"), "rt-a");
    assert.equal(await findTenantByAddress(db, "anyone@acme.example"), "rt-a", "catch-all");

    // The domain stops verifying (a re-check, as checkDomainForSession does): the alias stays saved but stops routing.
    await writeSettings(db, "rt-a", { ...(await readSettings(db, "rt-a")), domains: [{ ...domain, verified: false }] });
    const lapsed = await readSnapshot(db, "rt-a");
    assert.deepEqual(lapsed.aliases.sort(), ["rt.a+shop@cumuluscloud.app", "sales@acme.example"]);
    assert.deepEqual(routedAddresses(lapsed).sort(), ["rt.a+shop@cumuluscloud.app", "rt.a@cumuluscloud.app"]);
    await replaceRoutedAddresses(db, "rt-a", routedAddresses(lapsed));
    assert.equal(await findTenantByAddress(db, "sales@acme.example"), null);
    assert.equal(await findTenantByAddress(db, "anyone@acme.example"), null);
    assert.equal(await findTenantByAddress(db, "rt.a+shop@cumuluscloud.app"), "rt-a");

    // Verified again: it routes again, nothing re-added by hand.
    await writeSettings(db, "rt-a", { ...(await readSettings(db, "rt-a")), domains: [domain] });
    await replaceRoutedAddresses(db, "rt-a", routedAddresses(await readSnapshot(db, "rt-a")));
    assert.equal(await findTenantByAddress(db, "sales@acme.example"), "rt-a");
  } finally {
    await harness.close();
  }
});

test("a domain that changed hands: the old mailbox can still save, and verifying again doesn't take addresses back", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox, writeSnapshot } = await import("./mailbox.ts");
  const { readSettings, writeSettings, readSnapshot, readRouteState, publishRoutes } = await import("./records.ts");
  const { findTenantByAddress } = await import("./directory.ts");
  const harness = await createHarness();
  try {
    const { db, storageFor } = harness;
    const domain = { domain: "acme.example", catchAll: true, verified: true, txtName: "_cumulus-mail.acme.example", txtValue: "" };
    const setDomain = async (tenant: string, d: typeof domain) => writeSettings(db, tenant, { ...(await readSettings(db, tenant)), domains: [d] });
    const republish = async (tenant: string) => publishRoutes(db, tenant, (await readRouteState(db, tenant))!);
    await openMailbox(db, "hand-a", profile("hand-a", "hand.a@cumuluscloud.app", "A"));
    await openMailbox(db, "hand-b", profile("hand-b", "hand.b@cumuluscloud.app", "B"));
    await setDomain("hand-a", domain);
    await writeSnapshot(db, storageFor, "hand-a", { ...(await readSnapshot(db, "hand-a")), aliases: ["sales@acme.example"] });

    // acme stops pointing at A (A's check unroutes it); B verifies it and takes sales@ and the catch-all.
    await setDomain("hand-a", { ...domain, verified: false });
    await republish("hand-a");
    await setDomain("hand-b", domain);
    await writeSnapshot(db, storageFor, "hand-b", { ...(await readSnapshot(db, "hand-b")), aliases: ["sales@acme.example"] });
    assert.equal(await findTenantByAddress(db, "sales@acme.example"), "hand-b");

    // A's next save still works; the lapsed alias that B now has is dropped.
    const a = await writeSnapshot(db, storageFor, "hand-a", { ...(await readSnapshot(db, "hand-a")), signature: "still saving" });
    assert.deepEqual(a.aliases, []);

    // Even if A verifies again (both records left in DNS), B keeps sales@ and the catch-all.
    await setDomain("hand-a", domain);
    await republish("hand-a");
    assert.equal(await findTenantByAddress(db, "sales@acme.example"), "hand-b");
    assert.equal(await findTenantByAddress(db, "anyone@acme.example"), "hand-b");
    const rows = await db.query<{ tenant_id: string }>(`select tenant_id from cumulus_mail.address_routes where domain = 'acme.example'`);
    assert.deepEqual(rows.map((r) => r.tenant_id).sort(), ["hand-b", "hand-b"]);
    assert.equal(await findTenantByAddress(db, "hand.a@cumuluscloud.app"), "hand-a");
  } finally {
    await harness.close();
  }
});

test("a domain that changed hands: the new owner's check releases a former owner whose record is gone", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox, writeSnapshot } = await import("./mailbox.ts");
  const { readSettings, writeSettings, readSnapshot, readRouteState, publishRoutes } = await import("./records.ts");
  const { findTenantByAddress } = await import("./directory.ts");
  const { readTxt, releaseStaleDomainHolders } = await import("./domain-handover.ts");
  const harness = await createHarness();
  try {
    const { db, storageFor } = harness;
    const domain = { domain: "acme.example", catchAll: true, verified: true, txtName: "_cumulus-mail.acme.example", txtValue: "" };
    const setDomain = async (tenant: string, d: typeof domain) => writeSettings(db, tenant, { ...(await readSettings(db, tenant)), domains: [d] });
    const republish = async (tenant: string) => publishRoutes(db, tenant, (await readRouteState(db, tenant))!);
    await openMailbox(db, "move-a", profile("move-a", "move.a@cumuluscloud.app", "A"));
    await openMailbox(db, "move-b", profile("move-b", "move.b@cumuluscloud.app", "B"));
    await setDomain("move-a", domain);
    await writeSnapshot(db, storageFor, "move-a", { ...(await readSnapshot(db, "move-a")), aliases: ["sales@acme.example"] });
    assert.equal(await findTenantByAddress(db, "anyone@acme.example"), "move-a");

    // The domain is sold: B publishes its own record (A's is gone) and verifies. A never ran a check.
    await setDomain("move-b", domain);
    await republish("move-b");
    assert.equal(await findTenantByAddress(db, "anyone@acme.example"), "move-a", "without the handover A keeps it");
    await assert.rejects(
      async () => writeSnapshot(db, storageFor, "move-b", { ...(await readSnapshot(db, "move-b")), aliases: ["sales@acme.example"] }),
      /belongs to another mailbox/,
    );

    // A failed lookup releases nobody.
    assert.equal(await readTxt(async () => { throw new Error("SERVFAIL"); }, domain.txtName), null);
    // Both records still published: A keeps what it has.
    const both = [ownershipTxt("move-a", "acme.example").value, ownershipTxt("move-b", "acme.example").value];
    assert.deepEqual(await releaseStaleDomainHolders(db, "move-b", "acme.example", both), []);
    assert.equal(await findTenantByAddress(db, "sales@acme.example"), "move-a");

    // Only B's record: A is released, and B's routes are published.
    const txt = await readTxt(async () => [[ownershipTxt("move-b", "acme.example").value]], domain.txtName);
    assert.deepEqual(await releaseStaleDomainHolders(db, "move-b", "acme.example", txt!), ["move-a"]);
    await republish("move-b");
    assert.equal(await findTenantByAddress(db, "anyone@acme.example"), "move-b");
    await writeSnapshot(db, storageFor, "move-b", { ...(await readSnapshot(db, "move-b")), aliases: ["sales@acme.example"] });
    assert.equal(await findTenantByAddress(db, "sales@acme.example"), "move-b");
    assert.equal((await readSettings(db, "move-a")).domains[0]?.verified, false);
    assert.equal(await findTenantByAddress(db, "move.a@cumuluscloud.app"), "move-a", "A's own address stays");
  } finally {
    await harness.close();
  }
});

test("a mailbox whose own address is off Mail's domain never takes that address from the domain's verified owner", async () => {
  const { createHarness, profile } = await import("./test-support.ts");
  const { openMailbox, writeSnapshot } = await import("./mailbox.ts");
  const { readSettings, writeSettings, readSnapshot } = await import("./records.ts");
  const { findTenantByAddress, resetOwnAddressClaims } = await import("./directory.ts");
  const harness = await createHarness();
  try {
    const { db, storageFor } = harness;
    resetOwnAddressClaims();
    await openMailbox(db, "own-acme", profile("own-acme", "own.acme@cumuluscloud.app", "Owner"));
    const domain = { domain: "acme.example", catchAll: true, verified: true, txtName: "_cumulus-mail.acme.example", txtValue: "" };
    await writeSettings(db, "own-acme", { ...(await readSettings(db, "own-acme")), domains: [domain] });
    await writeSnapshot(db, storageFor, "own-acme", { ...(await readSnapshot(db, "own-acme")), aliases: ["ceo@acme.example"] });
    assert.equal(await findTenantByAddress(db, "ceo@acme.example"), "own-acme");

    // A sign-in whose Cumulus://ID reports a linked address on that domain: its mailbox opens and saves,
    // but neither the alias nor the catch-all moves to it.
    await openMailbox(db, "linked-x", profile("linked-x", "ceo@acme.example", "X"));
    await openMailbox(db, "linked-y", profile("linked-y", "cfo@acme.example", "Y"));
    await writeSnapshot(db, storageFor, "linked-x", { ...(await readSnapshot(db, "linked-x")), signature: "saved" });
    await writeSnapshot(db, storageFor, "linked-y", { ...(await readSnapshot(db, "linked-y")), signature: "saved" });
    assert.equal(await findTenantByAddress(db, "ceo@acme.example"), "own-acme", "alias kept");
    assert.equal(await findTenantByAddress(db, "cfo@acme.example"), "own-acme", "catch-all kept");
    const rows = await db.query<{ tenant_id: string }>(`select tenant_id from cumulus_mail.address_routes where domain = 'acme.example'`);
    assert.deepEqual([...new Set(rows.map((r) => r.tenant_id))], ["own-acme"]);
    const aliases = await db.query<{ n: string | number }>(`select count(*) as n from cumulus_mail.aliases where tenant_id = 'own-acme'`);
    assert.equal(Number(aliases[0]!.n), 1, "the owner's alias row is not deleted");

    // An outside address nobody routes is still routed to its mailbox, as before.
    await openMailbox(db, "linked-z", profile("linked-z", "z@elsewhere.example", "Z"));
    assert.equal(await findTenantByAddress(db, "z@elsewhere.example"), "linked-z");
  } finally {
    await harness.close();
  }
});
