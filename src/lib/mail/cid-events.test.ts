import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createHarness } from "./test-support.ts";
import { MAX_CID_EVENT_BYTES, handleCidEvent, noticeFor, parseCidEvent, readCidEventBody, tenantForBearer, tenantForCid, verifyCidEventSignature, type CidEvent } from "./cid-events.ts";
import { findTenantByAddress } from "./directory.ts";
import { readSnapshot } from "./records.ts";

let harness: Awaited<ReturnType<typeof createHarness>>;
before(async () => {
  harness = await createHarness();
  // The Better Auth tables (copied into migrations/ when sign-in is on in an app).
  const { readFileSync } = await import("node:fs");
  for (const stmt of readFileSync(new URL("../../../migrations/auth/0001_auth.sql", import.meta.url), "utf8").split(/;\s*\n/)) {
    if (stmt.trim()) await harness.db.query(stmt);
  }
});
after(async () => { await harness.close(); });

const CID = "cid_7c1e9a2b-3d4f-4a5b-8c6d-7e8f9a0b1c2d";
const at = new Date().toISOString();

async function sign(secret: string, body: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

test("signature: valid, wrong secret, tampered body, malformed header", async () => {
  const body = JSON.stringify({ cid: CID, type: "account.created", detail: {}, at });
  const sig = await sign("s3cret", body);
  assert.equal(await verifyCidEventSignature("s3cret", body, sig), true);
  assert.equal(await verifyCidEventSignature("other", body, sig), false);
  assert.equal(await verifyCidEventSignature("s3cret", body + " ", sig), false);
  assert.equal(await verifyCidEventSignature("s3cret", body, "sha256=zz"), false);
  assert.equal(await verifyCidEventSignature("s3cret", body, null), false);
  assert.equal(await verifyCidEventSignature("", body, sig), false);
});

test("parse refuses bad cids, types and dates", () => {
  assert.equal(parseCidEvent("nope"), null);
  assert.equal(parseCidEvent(JSON.stringify({ cid: "x", type: "account.created", at })), null);
  assert.equal(parseCidEvent(JSON.stringify({ cid: CID, type: "DROP TABLE", at })), null);
  assert.equal(parseCidEvent(JSON.stringify({ cid: CID, type: "session.created", at: "never" })), null);
  assert.ok(parseCidEvent(JSON.stringify({ cid: CID, type: "session.created", detail: { device: "Safari on iOS" }, at })));
});

test("account.created provisions the mailbox and publishes the address before Mail is opened", async () => {
  const e: CidEvent = { cid: CID, type: "account.created", detail: { username: "robin", mailAddress: "robin@cumuluscloud.app" }, at };
  assert.equal(await handleCidEvent(harness.db, e, "cumuluscloud.app"), "provisioned");
  const tenant = await tenantForCid(harness.db, CID);
  assert.ok(tenant && tenant !== CID, "the tenant is Mail's own user id, as for a signed-in session");
  assert.equal(await findTenantByAddress(harness.db, "robin@cumuluscloud.app"), tenant);
  // The account row is what the later sign-in finds (providerId cumulus-id, accountId = cid).
  const acct = await harness.db.query<{ userId: string }>(`select "userId" from "account" where "accountId" = $1 and "providerId" = 'cumulus-id'`, [CID]);
  assert.equal(acct[0]?.userId, tenant);
  // Provisioning again (a retried event) reuses the same tenant.
  assert.equal(await handleCidEvent(harness.db, e, "cumuluscloud.app"), "provisioned");
  assert.equal(await tenantForCid(harness.db, CID), tenant);
  // Another domain is ignored.
  assert.equal(await handleCidEvent(harness.db, { ...e, cid: "cid_00000000-0000-4000-8000-000000000000", detail: { mailAddress: "x@evil.example" } }, "cumuluscloud.app"), "ignored");
});

test("account.created names the Mail user with the display name the person chose, when the issuer sends it", async () => {
  const cid = "cid_22222222-2222-4222-8222-222222222222";
  const e: CidEvent = { cid, type: "account.created", detail: { username: "robin2", displayName: "Robin Hood", mailAddress: "robin2@cumuluscloud.app" }, at };
  assert.equal(await handleCidEvent(harness.db, e, "cumuluscloud.app"), "provisioned");
  const tenant = await tenantForCid(harness.db, cid);
  const user = await harness.db.query<{ name: string }>(`select "name" from "user" where "id" = $1`, [tenant]);
  assert.equal(user[0]?.name, "Robin Hood");
});

test("security events land once in the inbox; none without a mailbox", async () => {
  const e: CidEvent = { cid: CID, type: "session.created", detail: { device: "Safari on iOS", country: "GB", method: "password+pin" }, at };
  assert.equal(await handleCidEvent(harness.db, e, "cumuluscloud.app"), "notified");
  assert.equal(await handleCidEvent(harness.db, e, "cumuluscloud.app"), "duplicate");
  const snap = await readSnapshot(harness.db, (await tenantForCid(harness.db, CID))!);
  const notice = snap.messages.find((m) => m.subject === "New sign-in to your Cumulus://ID");
  assert.ok(notice);
  assert.equal(notice.folder, "inbox");
  assert.equal(notice.from.email, "security@cumuluscloud.app");
  assert.match(notice.body, /Safari on iOS in GB/);
  assert.ok(notice.labels.includes("Security"));
  assert.equal(await handleCidEvent(harness.db, { ...e, cid: "cid_11111111-1111-4111-8111-111111111111" }, "cumuluscloud.app"), "no-mailbox");
  assert.equal(await handleCidEvent(harness.db, { ...e, type: "profile.updated" }, "cumuluscloud.app"), "ignored");
});

test("every forwarded security event has a notice", () => {
  for (const type of ["session.created", "session.revoked_all", "password.changed", "pin.set", "pin.changed", "signin.paused", "passkey.added", "passkey.removed", "mfa.enabled", "mfa.disabled", "identity.linked", "identity.unlinked", "mail_key.published", "mail_key.revoked"]) {
    assert.ok(noticeFor({ cid: CID, type, detail: {}, at }), type);
  }
});

test("account.deleted stops routing the address; stored mail stays", async () => {
  const tenant = (await tenantForCid(harness.db, CID))!;
  assert.equal(await findTenantByAddress(harness.db, "robin@cumuluscloud.app"), tenant);
  const before = (await readSnapshot(harness.db, tenant)).messages.length;
  assert.equal(await handleCidEvent(harness.db, { cid: CID, type: "account.deleted", detail: { username: "robin" }, at }, "cumuluscloud.app"), "unrouted");
  assert.equal(await findTenantByAddress(harness.db, "robin@cumuluscloud.app"), null);
  assert.equal((await readSnapshot(harness.db, tenant)).messages.length, before);
});

test("a paused PIN sign-in tells the owner their password is known", () => {
  const n = noticeFor({ cid: "cid_x", type: "signin.paused", detail: { path: "pin", failures: 10 }, at: "2026-11-12T00:00:00.000Z" })!;
  assert.match(n.body, /10 wrong PINs/);
  assert.match(n.body, /change it now/);
});

test("the daily PIN cap says 24 hours, and that a recovery code still works", () => {
  const n = noticeFor({ cid: "cid_x", type: "signin.paused", detail: { path: "pin-day", failures: 30 }, at: "2026-11-12T00:00:00.000Z" })!;
  assert.match(n.body, /30 wrong PINs/);
  assert.match(n.body, /24 hours \(a recovery code still signs in\)/);
  assert.match(n.body, /change it now/);
  assert.doesNotMatch(noticeFor({ cid: "cid_x", type: "signin.paused", detail: { path: "pin", failures: 10 }, at: "2026-11-12T00:00:00.000Z" })!.body, /24 hours/);
});

test("profile.updated renames the mailbox only while it still shows the previous name", async () => {
  const { sealText } = await import("./field-crypto.ts");
  const { writeSnapshot } = await import("./mailbox.ts");
  const cid = "cid_33333333-3333-4333-8333-333333333333";
  const created: CidEvent = { cid, type: "account.created", detail: { username: "maid", displayName: "Marian", mailAddress: "maid@cumuluscloud.app" }, at };
  assert.equal(await handleCidEvent(harness.db, created, "cumuluscloud.app"), "provisioned");
  const tenant = (await tenantForCid(harness.db, cid))!;
  const name = async () => (await readSnapshot(harness.db, tenant)).me.name;
  const t = (s: number) => new Date(Date.parse(at) + s * 1000).toISOString();
  const renamed = (displayName: string, previous: string, when: string): CidEvent => ({ cid, type: "profile.updated", detail: { displayName, previous }, at: when });
  assert.equal(await name(), "Marian");
  const tab = await readSnapshot(harness.db, tenant); // a tab opened before the rename
  assert.equal(await handleCidEvent(harness.db, renamed("Maid Marian", "Marian", t(10)), "cumuluscloud.app"), "renamed");
  assert.equal(await name(), "Maid Marian");
  // That tab's next full save still says "Marian": the rename stays.
  await writeSnapshot(harness.db, harness.storageFor, tenant, { ...tab, signature: "from the old tab" });
  assert.equal(await name(), "Maid Marian");

  // Out of order: B→C arrives, then the older A→B retry; Mail ends on C.
  assert.equal(await handleCidEvent(harness.db, renamed("Marian F.", "Maid Marian", t(30)), "cumuluscloud.app"), "renamed");
  assert.equal(await handleCidEvent(harness.db, renamed("Maid Marian", "Marian", t(10)), "cumuluscloud.app"), "ignored");
  assert.equal(await name(), "Marian F.");
  // The tab opened before both renames still sends "Marian": the newest name stays.
  await writeSnapshot(harness.db, harness.storageFor, tenant, { ...tab, signature: "older tab again" });
  assert.equal(await name(), "Marian F.");

  // A name chosen in Mail itself stays the person's choice.
  await harness.db.query(`update cumulus_mail.mailboxes set display_name = $2 where tenant_id = $1`, [tenant, sealText(tenant, "Lady Marian")]);
  assert.equal(await handleCidEvent(harness.db, renamed("M. Fitzwalter", "Marian F.", t(40)), "cumuluscloud.app"), "ignored");
  assert.equal(await name(), "Lady Marian");
  // Header-breaking characters never get in.
  await harness.db.query(`update cumulus_mail.mailboxes set display_name = $2 where tenant_id = $1`, [tenant, sealText(tenant, "Old")]);
  assert.equal(await handleCidEvent(harness.db, renamed('Eve <eve@evil.example>\r\nBcc: x', "Old", t(50)), "cumuluscloud.app"), "renamed");
  assert.doesNotMatch(await name(), /[<>\r\n"]/);
  // Someone without Mail: nothing to do, and answered as done (no retries for an hour).
  assert.equal(await handleCidEvent(harness.db, { ...renamed("X", "Y", t(60)), cid: "cid_44444444-4444-4444-8444-444444444444" }, "cumuluscloud.app"), "ignored");
});

test("after account.deleted, opening, saving or a domain check never routes the address again; Mail's sessions end", async () => {
  const { openMailbox, writeSnapshot } = await import("./mailbox.ts");
  const { publishRoutes, readRouteState } = await import("./records.ts");
  const cid = "cid_55555555-5555-4555-8555-555555555555";
  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.created", detail: { username: "gone", displayName: "Gone", mailAddress: "gone@cumuluscloud.app" }, at }, "cumuluscloud.app"), "provisioned");
  const tenant = (await tenantForCid(harness.db, cid))!;
  await harness.db.query(`insert into "session" ("id", "expiresAt", "token", "updatedAt", "userId") values ('s-gone', now() + interval '1 day', 'tok-gone', now(), $1)`, [tenant]);
  assert.equal(await findTenantByAddress(harness.db, "gone@cumuluscloud.app"), tenant);

  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.deleted", detail: {}, at }, "cumuluscloud.app"), "unrouted");
  assert.equal(await findTenantByAddress(harness.db, "gone@cumuluscloud.app"), null);
  assert.equal((await harness.db.query(`select 1 from "session" where "userId" = $1`, [tenant])).length, 0, "Mail sign-in ended");

  // A tab or token still around afterwards: open, save, domain check.
  const profile = (await readSnapshot(harness.db, tenant)).me;
  await openMailbox(harness.db, tenant, profile);
  const snap = await readSnapshot(harness.db, tenant);
  await writeSnapshot(harness.db, harness.storageFor, tenant, { ...snap, settings: { ...snap.settings!, closedAt: undefined } });
  await publishRoutes(harness.db, tenant, (await readRouteState(harness.db, tenant))!);
  assert.equal(await findTenantByAddress(harness.db, "gone@cumuluscloud.app"), null, "still unrouted");
  assert.equal((await readSnapshot(harness.db, tenant)).settings?.closedAt, new Date(at).toISOString(), "a client can't clear it");
});

test("account.deleted revokes the mailbox's IMAP bridge app passwords, calendar link and share links, as it ends Mail's sessions", async () => {
  const { checkToken, createToken } = await import("./bridge/tokens.ts");
  const { feedTenant, rotateFeed } = await import("./calendar-feed.ts");
  const env = { MAIL_BRIDGE: "on" };
  const cid = "cid_66666666-6666-4666-8666-666666666666";
  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.created", detail: { username: "imapgone", displayName: "Gone", mailAddress: "imapgone@cumuluscloud.app" }, at }, "cumuluscloud.app"), "provisioned");
  const tenant = (await tenantForCid(harness.db, cid))!;
  const { token } = await createToken(harness.db, tenant, "Thunderbird", { env });
  const feed = await rotateFeed(harness.db, tenant);
  assert.equal(await feedTenant(harness.db, feed), tenant);
  const { sqlShareLedger } = await import("./share.ts");
  const grant = { jti: "jti-imapgone", tenantId: tenant, blobId: "blob-imapgone", exp: Date.now() + 60_000 };
  await sqlShareLedger(harness.db).issue(grant);
  assert.equal((await checkToken(harness.db, `Bearer ${token}`, { env })).ok, true);
  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.deleted", detail: {}, at }, "cumuluscloud.app"), "unrouted");
  assert.deepEqual(await checkToken(harness.db, `Bearer ${token}`, { env }), { ok: false, reason: "revoked" });
  assert.equal(await feedTenant(harness.db, feed), null, "the calendar link no longer opens");
  assert.equal(await sqlShareLedger(harness.db).status(grant.jti), "revoked", "attachment links stop");
});

test("account.deleted stops publishing the mailbox's OpenPGP key (WKD), and a later settings write doesn't put it back", async () => {
  const { generateMailKey } = await import("./openpgp.ts");
  const { readSettings, writeSettings } = await import("./records.ts");
  const { wkdLocalHash } = await import("./pgp-keys.ts");
  const { wkdResponse } = await import("./wkd.ts");
  const cid = "cid_77777777-7777-4777-8777-777777777777";
  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.created", detail: { username: "keygone", displayName: "Key", mailAddress: "keygone@cumuluscloud.app" }, at }, "cumuluscloud.app"), "provisioned");
  const tenant = (await tenantForCid(harness.db, cid))!;
  const key = await generateMailKey("Key", "keygone@cumuluscloud.app", "passphrase-keygone");
  await writeSettings(harness.db, tenant, { ...(await readSettings(harness.db, tenant)), mailboxKey: { publicKey: key.publicKey, privateKey: key.privateKey, fingerprint: "" } });
  const path = `/.well-known/openpgpkey/hu/${await wkdLocalHash("keygone")}`;
  assert.equal((await wkdResponse(harness.db, path, "cumuluscloud.app"))?.status, 200);
  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.deleted", detail: {}, at }, "cumuluscloud.app"), "unrouted");
  assert.equal((await wkdResponse(harness.db, path, "cumuluscloud.app"))?.status, 404, "no key for a closed address");
  const closed = await readSettings(harness.db, tenant);
  assert.ok(closed.mailboxKey, "the stored key itself is kept with the mail");
  await writeSettings(harness.db, tenant, closed);
  assert.equal((await wkdResponse(harness.db, path, "cumuluscloud.app"))?.status, 404, "a server-side settings write publishes nothing");
});

test("account.deleted sends nothing more under the closed name: scheduled drafts, undelivered sent mail and queued outside mail", async () => {
  const { insertMessage } = await import("./records.ts");
  const { openMailbox } = await import("./mailbox.ts");
  const { releaseScheduledMail } = await import("./release.ts");
  const { profile } = await import("./test-support.ts");
  const cid = "cid_88888888-8888-4888-8888-888888888888";
  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.created", detail: { username: "sendgone", displayName: "Send", mailAddress: "sendgone@cumuluscloud.app" }, at }, "cumuluscloud.app"), "provisioned");
  const tenant = (await tenantForCid(harness.db, cid))!;
  await openMailbox(harness.db, "sendgone-bea", profile("sendgone-bea", "bea.sendgone@cumuluscloud.app", "Bea"));
  const message = (id: string, folder: "drafts" | "sent", extra?: { scheduleAt: string }) => ({
    id, threadId: `t-${id}`, folder, from: { name: "Send", email: "sendgone@cumuluscloud.app" },
    to: [{ name: "Bea", email: "bea.sendgone@cumuluscloud.app" }], cc: [], subject: id, body: id,
    at: new Date().toISOString(), unread: false, starred: false, labels: [], ...(extra ? { extra } : {}),
  });
  await insertMessage(harness.db, tenant, message("sg-scheduled", "drafts", { scheduleAt: "2000-01-01T00:00:00.000Z" }), null);
  await insertMessage(harness.db, tenant, message("sg-unsent", "sent"), null);
  await harness.db.query(
    `insert into cumulus_mail.outbound_queue (tenant_id, id, message_id, recipient, recipient_bidx, mail_from, raw) values ($1, 'q1', 'sg-old', 'x', 'x', 'x', 'sealed-copy')`,
    [tenant],
  );
  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.deleted", detail: {}, at }, "cumuluscloud.app"), "unrouted");
  const report = await releaseScheduledMail(harness.db, harness.storageFor, Date.now() + 2 * 60_000);
  assert.equal(report.released, 0);
  const inbox = await harness.db.query(`select id from cumulus_mail.messages where tenant_id = 'sendgone-bea'`);
  assert.equal(inbox.length, 0, "nothing reached the recipient");
  const draft = await harness.db.query<{ folder: string }>(`select folder from cumulus_mail.messages where tenant_id = $1 and id = 'sg-scheduled'`, [tenant]);
  assert.equal(draft[0]?.folder, "drafts", "the draft is kept, unsent");
  const queued = await harness.db.query<{ status: string; raw: string }>(`select status, raw from cumulus_mail.outbound_queue where tenant_id = $1`, [tenant]);
  assert.deepEqual(queued, [{ status: "failed", raw: "" }]);
});

test("account.deleted cancels the mailbox's Stripe subscription when the operator's Stripe switch is on; a retry or a gone one is fine", async () => {
  const cid = "cid_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.created", detail: { username: "paidgone", displayName: "Paid", mailAddress: "paidgone@cumuluscloud.app" }, at }, "cumuluscloud.app"), "provisioned");
  const tenant = (await tenantForCid(harness.db, cid))!;
  await harness.db.query(`update cumulus_mail.mailboxes set stripe_subscription_id = 'sub_Paid123', plan_status = 'active' where tenant_id = $1`, [tenant]);
  const calls: string[] = [];
  let fail: string | null = "Stripe DELETE /v1/subscriptions/sub_Paid123 failed: HTTP 500";
  const stripe = async (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    if (fail) throw new Error(fail);
    return {};
  };
  const deleted = { cid, type: "account.deleted" as const, detail: {}, at };
  // Without the switch nothing is sent to Stripe.
  assert.equal(await handleCidEvent(harness.db, deleted, "cumuluscloud.app"), "unrouted");
  assert.deepEqual(calls, []);
  // Stripe down: the event fails (Cumulus ID retries it); the mailbox is closed already.
  await assert.rejects(() => handleCidEvent(harness.db, deleted, "cumuluscloud.app", { stripe }), /HTTP 500/);
  fail = null;
  assert.equal(await handleCidEvent(harness.db, deleted, "cumuluscloud.app", { stripe }), "unrouted");
  assert.deepEqual(calls, ["DELETE /v1/subscriptions/sub_Paid123", "DELETE /v1/subscriptions/sub_Paid123"]);
  fail = "Stripe DELETE /v1/subscriptions/sub_Paid123 failed: No such subscription: 'sub_Paid123'";
  assert.equal(await handleCidEvent(harness.db, deleted, "cumuluscloud.app", { stripe }), "unrouted", "already gone counts as done");
  await harness.db.query(`update cumulus_mail.mailboxes set plan_status = 'canceled' where tenant_id = $1`, [tenant]);
  assert.equal(await handleCidEvent(harness.db, deleted, "cumuluscloud.app", { stripe }), "unrouted");
  assert.equal(calls.length, 3, "a canceled plan is not cancelled again");
});

test("a bearer token's tenant is the person's linked Mail user, the same one account events use", async () => {
  const cid = "cid_66666666-6666-4666-8666-666666666666";
  assert.equal(await handleCidEvent(harness.db, { cid, type: "account.created", detail: { username: "bear", displayName: "Bear", mailAddress: "bear@cumuluscloud.app" }, at }, "cumuluscloud.app"), "provisioned");
  const linked = await tenantForCid(harness.db, cid);
  assert.ok(linked && linked !== cid);
  assert.equal(await tenantForBearer(harness.db, cid, { email: "bear@cumuluscloud.app", name: "Bear" }), linked);
  // Someone who never opened Mail: linked on first use, and the next sign-in of any kind finds the same user.
  const fresh = "cid_77777777-7777-4777-8777-777777777777";
  const first = await tenantForBearer(harness.db, fresh, { email: "fresh@cumuluscloud.app", name: "Fresh" });
  assert.notEqual(first, fresh);
  assert.equal(await tenantForCid(harness.db, fresh), first);
});

test("Mail's bearer sign-in resolves its tenant through tenantForBearer (not the token's sub)", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./mailbox.server.ts", import.meta.url), "utf8");
  const branch = source.slice(source.indexOf("if (bearerToken && unverifiedIssuer(bearerToken) === cumulusIssuer())"), source.indexOf("} else {", source.indexOf("if (bearerToken && unverifiedIssuer")));
  assert.match(branch, /const tenantId = await tenantForBearer\(/);
  assert.doesNotMatch(branch, /const tenantId = await tenantFromCumulusToken\(/);
});

test("account.deleted for a cid Mail doesn't know never links by email or closes anyone else's mailbox", async () => {
  // Carol has a mailbox; an event for some other cid carrying her username must leave it alone.
  const carolCid = "cid_99999999-9999-4999-8999-999999999999";
  assert.equal(await handleCidEvent(harness.db, { cid: carolCid, type: "account.created", detail: { username: "carol", displayName: "Carol", mailAddress: "carol@cumuluscloud.app" }, at }, "cumuluscloud.app"), "provisioned");
  const carol = await tenantForCid(harness.db, carolCid);
  const other = "cid_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  assert.equal(await handleCidEvent(harness.db, { cid: other, type: "account.deleted", detail: { username: "carol" }, at }, "cumuluscloud.app"), "no-mailbox");
  assert.equal(await tenantForCid(harness.db, other), null, "not linked");
  assert.equal(await findTenantByAddress(harness.db, "carol@cumuluscloud.app"), carol, "still routed");
});


test("the event body is read only up to the cap: an oversized or endless anonymous POST is refused unread", async () => {
  const small = '{"cid":"cid_x","type":"account.created","detail":{},"at":"2026-01-01T00:00:00Z"}';
  assert.equal(await readCidEventBody(new Request("http://localhost/api/cid-events", { method: "POST", body: small })), small);
  const declared = new Request("http://localhost/api/cid-events", {
    method: "POST",
    body: "x",
    headers: { "content-length": String(MAX_CID_EVENT_BYTES + 1) },
  });
  assert.equal(await readCidEventBody(declared), null);
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(4096).fill(65));
    },
  });
  const chunked = new Request("http://localhost/api/cid-events", { method: "POST", body: endless, duplex: "half" } as RequestInit);
  assert.equal(await readCidEventBody(chunked), null);
  assert.ok(pulled <= MAX_CID_EVENT_BYTES / 4096 + 2, `stopped after ${pulled} chunks`);
  // Everything receiveCidEvent accepts (16,384 characters, any of them) fits under the cap.
  assert.ok(MAX_CID_EVENT_BYTES >= 16_384 * 4);
});

test("an address given to a second Cumulus ID never links that ID to the first one's Mail user", async () => {
  const first = "cid_5e1a0c2d-7b3f-4e9a-8d21-0a6b5c4d3e2f";
  const second = "cid_9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
  const created = (cid: string): CidEvent => ({ cid, type: "account.created", detail: { username: "reuse", mailAddress: "reuse@cumuluscloud.app" }, at });
  assert.equal(await handleCidEvent(harness.db, created(first), "cumuluscloud.app"), "provisioned");
  const owner = await tenantForCid(harness.db, first);
  assert.ok(owner);
  // The issuer hands reuse@ to a new account: its event, its bearer and a direct link all refuse.
  assert.equal(await handleCidEvent(harness.db, created(second), "cumuluscloud.app"), "ignored");
  assert.equal(await tenantForCid(harness.db, second, { email: "reuse@cumuluscloud.app", name: "Reuse" }), null);
  await assert.rejects(() => tenantForBearer(harness.db, second, { email: "reuse@cumuluscloud.app", name: "Reuse" }), /No Mail user/);
  const links = await harness.db.query<{ accountId: string }>(`select "accountId" from "account" where "userId" = $1`, [owner]);
  assert.deepEqual(links.map((row) => row.accountId), [first]);
  // The first ID still reaches its own mailbox.
  assert.equal(await tenantForCid(harness.db, first, { email: "reuse@cumuluscloud.app", name: "Reuse" }), owner);
});
