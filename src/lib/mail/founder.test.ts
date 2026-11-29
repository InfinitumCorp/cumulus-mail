import assert from "node:assert/strict";
import { test } from "node:test";
import { requestDeletion, purgeMailbox } from "./account-deletion.ts";
import { findTenantByAddress } from "./directory.ts";
import {
  FOUNDER_CID,
  FOUNDER_NAME,
  FOUNDER_UNREGISTERED_ALIAS,
  ensureFounderMailbox,
  founderAddress,
  founderIssuedAddress,
  founderProfile,
} from "./founder.ts";
import { ingestInboundEmail } from "./inbound.ts";
import { openMailbox, writeSnapshot } from "./mailbox.ts";
import { readSnapshot } from "./records.ts";
import { provisionMailbox } from "./seed.ts";
import { createHarness, profile } from "./test-support.ts";

const RAW = new TextEncoder().encode(
  [
    "From: Ada <ada@example.com>",
    "To: William <william@cumuluscloud.app>",
    "Subject: Admin",
    "Content-Type: text/plain",
    "",
    "The mailbox was already here.",
  ].join("\r\n"),
);

test("the admin mailbox exists before a Cumulus ID login and keeps its address", async () => {
  const harness = await createHarness();
  try {
    assert.equal(await findTenantByAddress(harness.db, founderAddress()), null);
    await provisionMailbox(harness.db, FOUNDER_CID, {
      ...founderProfile(),
      email: founderIssuedAddress(),
      name: "williamaaronturner",
    });
    await ensureFounderMailbox(harness.db);
    await ensureFounderMailbox(harness.db);

    assert.equal(await findTenantByAddress(harness.db, founderAddress()), FOUNDER_CID);
    assert.equal(await findTenantByAddress(harness.db, founderIssuedAddress()), FOUNDER_CID);
    assert.equal(await findTenantByAddress(harness.db, FOUNDER_UNREGISTERED_ALIAS), FOUNDER_CID);
    assert.equal(await findTenantByAddress(harness.db, "william+notes@cumuluscloud.app"), FOUNDER_CID);

    const box = await readSnapshot(harness.db, FOUNDER_CID);
    assert.equal(box.me.email, founderAddress());
    assert.equal(box.me.name, FOUNDER_NAME);
    assert.equal(box.me.cid, `cid:${FOUNDER_CID}`);
    assert.ok(box.aliases.includes(founderIssuedAddress()));
    assert.ok(box.aliases.includes(FOUNDER_UNREGISTERED_ALIAS));

    const stored = await ingestInboundEmail(harness.db, harness.storageFor, {
      from: "ada@example.com",
      to: founderAddress(),
      raw: RAW,
    });
    assert.equal(stored.stored.length, 1);
    const after = await readSnapshot(harness.db, FOUNDER_CID);
    assert.equal(after.messages.find((message) => message.subject === "Admin")?.body, "The mailbox was already here.");

    // A login for this Cumulus://ID opens the same mailbox, even when the token still carries the username address.
    const opened = await openMailbox(harness.db, FOUNDER_CID, {
      ...founderProfile(),
      email: founderIssuedAddress(),
      name: "williamaaronturner",
    });
    assert.equal(opened.me.email, founderAddress());
    assert.equal(opened.me.name, FOUNDER_NAME);
    assert.equal(opened.messages.length, after.messages.length);
  } finally {
    await harness.close();
  }
});

test("a save cannot drop the admin addresses or give them to someone else", async () => {
  const harness = await createHarness();
  try {
    await ensureFounderMailbox(harness.db);
    const current = await readSnapshot(harness.db, FOUNDER_CID);
    const saved = await writeSnapshot(harness.db, harness.storageFor, FOUNDER_CID, {
      ...current,
      aliases: ["william.notes@cumuluscloud.app"],
      me: { ...current.me, name: "William", email: "someone@example.com" },
    });
    assert.equal(saved.me.email, founderAddress());
    assert.equal(saved.me.name, "William");
    assert.ok(saved.aliases.includes("william.notes@cumuluscloud.app"));
    assert.ok(saved.aliases.includes(founderIssuedAddress()));
    assert.ok(saved.aliases.includes(FOUNDER_UNREGISTERED_ALIAS));
    assert.equal(await findTenantByAddress(harness.db, founderAddress()), FOUNDER_CID);

    await assert.rejects(
      () => provisionMailbox(harness.db, "other-tenant", profile("other-tenant", founderAddress(), "Other")),
      /another mailbox/,
    );
    await openMailbox(harness.db, "other-tenant", profile("other-tenant", "other.tenant@cumuluscloud.app", "Other"));
    const other = await readSnapshot(harness.db, "other-tenant");
    await assert.rejects(
      () => writeSnapshot(harness.db, harness.storageFor, "other-tenant", { ...other, aliases: [founderAddress()] }),
      /another mailbox|verified domains|belongs/,
    );
  } finally {
    await harness.close();
  }
});

test("the admin mailbox is not deleted", async () => {
  const harness = await createHarness();
  try {
    await ensureFounderMailbox(harness.db);
    await assert.rejects(() => requestDeletion(harness.db, FOUNDER_CID), /not deleted/);
    await assert.rejects(
      () => purgeMailbox(harness.db, harness.storageFor(FOUNDER_CID), FOUNDER_CID),
      /not deleted/,
    );
    assert.equal(await findTenantByAddress(harness.db, founderAddress()), FOUNDER_CID);
  } finally {
    await harness.close();
  }
});
