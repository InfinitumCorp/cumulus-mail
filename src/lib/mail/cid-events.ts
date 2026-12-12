/**
 * Account events from Cumulus://ID, the way a Google Account and Gmail work together:
 *
 * - `account.created`: the person's mailbox exists (and its address receives mail) the moment the
 *   Cumulus://ID is created, before they ever open Mail.
 * - Security events (a new sign-in, a password or PIN changed, the authenticator app turned on or
 *   off, a linked account, a mail key published, everyone signed out): a short notice lands in the
 *   person's inbox from Cumulus://ID, so a change they didn't make is noticed.
 *
 * Cumulus://ID POSTs `{ cid, type, detail, at }` with `x-cid-signature: sha256=<hex HMAC-SHA256 of
 * the raw body>` (secret `CID_EVENTS_SECRET`, the same value as the issuer's `EVENTS_WEBHOOK_SECRET`).
 * - `account.deleted`: the mailbox's addresses (including aliases) stop receiving mail, so new mail to a
 *   deleted Cumulus://ID bounces. Stored mail is kept; Cumulus://ID never gives the address to anyone else.
 *
 * Notices are idempotent: a retried event stores nothing new. Nothing here creates a mailbox for a
 * security event alone; only `account.created` (or opening Mail) does.
 */
import { assertTenantId } from "../storage/adapter.ts";
import { sha256Hex } from "../storage/index.ts";
import type { MailMessage } from "./model.ts";
import type { MailQuery } from "./query.ts";
import type { StripeClient } from "./billing.ts";
import { insertMessage, lockMailbox, readSettings, writeSettings } from "./records.ts";
import { withTransaction } from "./query.ts";
import { replaceRoutedAddresses } from "./directory.ts";
import { disableFeed } from "./calendar-feed.ts";
import { provisionMailbox } from "./seed.ts";
import { cleanDisplayName } from "./mailbox.ts";
import { openText, sealText } from "./field-crypto.ts";

export type CidEvent = {
  cid: string;
  type: string;
  detail: Record<string, string | number | boolean | null>;
  at: string;
};

const enc = new TextEncoder();

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Constant-time check of `sha256=<hex>` against HMAC-SHA256(secret, body). */
export async function verifyCidEventSignature(secret: string, body: string, header: string | null): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const given = hexToBytes(header.slice(7));
  if (!given) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const want = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= want[i]! ^ given[i]!;
  return diff === 0;
}

/**
 * Bytes read from a `/api/cid-events` body before giving up. receiveCidEvent refuses more than 16,384
 * characters, which is at most 4 bytes each in UTF-8; past that the body is refused unread, so an
 * anonymous POST cannot make the server buffer a large upload before the signature is checked.
 */
export const MAX_CID_EVENT_BYTES = 65_536;

/** The event body as text, or null when it is larger than MAX_CID_EVENT_BYTES (answer 413). */
export async function readCidEventBody(request: Request, max: number = MAX_CID_EVENT_BYTES): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  const { readCappedText } = await import("../csp-report.ts");
  return readCappedText(request, max);
}

export function parseCidEvent(body: string): CidEvent | null {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const e = v as Record<string, unknown>;
  if (typeof e.cid !== "string" || !/^cid_[0-9a-f-]{36}$/.test(e.cid)) return null;
  if (typeof e.type !== "string" || !/^[a-z_.]{3,60}$/.test(e.type)) return null;
  if (typeof e.at !== "string" || Number.isNaN(Date.parse(e.at))) return null;
  const detail = e.detail && typeof e.detail === "object" && !Array.isArray(e.detail) ? (e.detail as CidEvent["detail"]) : {};
  return { cid: e.cid, type: e.type, detail, at: new Date(e.at).toISOString() };
}

const ACCOUNT_URL = "https://id.cumuluscloud.app/account";
const s = (v: unknown) => (typeof v === "string" ? v.slice(0, 120) : typeof v === "number" ? String(v) : "");

/** Subject and body for a security notice, or null for events that don't warrant one. */
export function noticeFor(e: CidEvent): { subject: string; body: string } | null {
  const when = new Date(e.at).toUTCString();
  const notYou = `If this wasn't you, open ${ACCOUNT_URL}#devices, sign out the sessions you don't recognise, and change your password and PIN.`;
  const d = e.detail;
  switch (e.type) {
    case "session.created":
      return {
        subject: "New sign-in to your Cumulus://ID",
        body: `Your Cumulus://ID was used to sign in on ${s(d.device) || "a device"}${s(d.country) ? ` in ${s(d.country)}` : ""} at ${when}, with ${s(d.method).replaceAll("+", " + ") || "a password and PIN"}.\n\n${notYou}`,
      };
    case "password.changed":
      return { subject: "Your Cumulus://ID password was changed", body: `Your password was changed at ${when}.\n\n${notYou}` };
    case "pin.set":
      return { subject: "A PIN was set on your Cumulus://ID", body: `A 4-digit PIN was set at ${when}. Every sign-in now asks for it after your password.\n\n${notYou}` };
    case "signin.paused": {
      const pin = d.path === "pin" || d.path === "pin-day";
      const what = pin ? "wrong PINs" : d.path === "password" ? "wrong passwords" : d.path === "recovery" ? "wrong recovery codes" : "wrong codes";
      // "pin-day": the daily cap on wrong PINs (30 a day), which a correct PIN doesn't clear.
      const howLong = d.path === "pin-day" ? "for 24 hours (a recovery code still signs in)" : "for 15 minutes";
      return {
        subject: "Sign-in to your Cumulus://ID was paused",
        body: `Someone entered ${s(d.failures) || "too many"} ${what} for your Cumulus://ID, so that way of signing in is paused ${howLong} (since ${when}).${pin ? " They had your password: change it now." : ""}\n\n${notYou}`,
      };
    }
    case "pin.changed":
      return { subject: "Your Cumulus://ID PIN was changed", body: `Your 4-digit PIN was changed at ${when}.\n\n${notYou}` };
    case "passkey.added":
      return { subject: "A passkey was added to your Cumulus://ID", body: `The passkey “${s(d.label) || "Passkey"}” was added at ${when}. It can now sign in to your account.\n\n${notYou}` };
    case "passkey.removed":
      return { subject: "A passkey was removed from your Cumulus://ID", body: `The passkey “${s(d.label) || "Passkey"}” was removed at ${when}.\n\n${notYou}` };
    case "mfa.enabled":
      return { subject: "Authenticator app turned on", body: `Your Cumulus://ID now asks for an authenticator app code after your PIN (since ${when}).\n\n${notYou}` };
    case "mfa.disabled":
      return { subject: "Authenticator app turned off", body: `Your Cumulus://ID no longer asks for an authenticator app code (since ${when}).\n\n${notYou}` };
    case "identity.linked":
      return { subject: "An account was linked to your Cumulus://ID", body: `A ${s(d.provider) || "sign-in"} account was linked at ${when}. It can now sign in to your Cumulus://ID.\n\n${notYou}` };
    case "identity.unlinked":
      return { subject: "An account was unlinked from your Cumulus://ID", body: `A ${s(d.provider) || "sign-in"} account was unlinked at ${when}.\n\n${notYou}` };
    case "session.revoked_all":
      return { subject: "You were signed out everywhere else", body: `${s(d.count) || "Your other"} sessions were signed out at ${when}${s(d.by) ? ` by your ${s(d.by)}` : ""}.\n\n${notYou}` };
    case "mail_key.published":
      return { subject: "A mail encryption key was published", body: `The OpenPGP key ${s(d.fingerprint)} was published for your address at ${when}. People will encrypt mail to it.\n\n${notYou}` };
    case "mail_key.revoked":
      return { subject: "A mail encryption key was withdrawn", body: `A published OpenPGP key was withdrawn at ${when}.\n\n${notYou}` };
    default:
      return null;
  }
}

function betterAuthId(): string {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(64));
  let out = "";
  for (const b of bytes) if (b < 248 && out.length < 32) out += A[b % 62];
  return out;
}

/**
 * Mail's tenant for a Cumulus://ID is the Better Auth user its sign-in created (the cid is that
 * user's `account.accountId`), not the cid itself. Look it up; with `create`, make the user and
 * account rows the first sign-in would make, so an event that arrives first (account.created) and
 * the later sign-in land on the same tenant. Later sign-ins find the account by (providerId,
 * accountId), or link by the verified email (Cumulus ID providers are trusted for linking).
 */
export async function tenantForCid(
  db: MailQuery,
  cid: string,
  create?: { email: string; name: string },
): Promise<string | null> {
  try {
    return await findOrLinkUser(db, cid, create);
  } catch (error) {
    // Two first requests for one person at once (a bearer call and the account event, say): the other one created
    // the user a moment ago, so the unique email refused this insert. Look again; it is found now.
    if (!create) throw error;
    return findOrLinkUser(db, cid, create);
  }
}

async function findOrLinkUser(
  db: MailQuery,
  cid: string,
  create?: { email: string; name: string },
): Promise<string | null> {
  const found = await db.query<{ userId: string }>(
    `select "userId" from "account" where "accountId" = $1 and "providerId" like 'cumulus-id%' order by "createdAt" limit 1`,
    [cid],
  );
  if (found[0]) return found[0].userId;
  if (!create) return null;
  const byEmail = await db.query<{ id: string }>(`select "id" from "user" where "email" = $1 limit 1`, [create.email]);
  if (byEmail[0]) {
    // That user already belongs to another Cumulus ID (an address the issuer gave out again after the first
    // account was deleted): never hand the earlier person's stored mail, calendar and keys to this one.
    const other = await db.query<{ accountId: string }>(
      `select "accountId" from "account" where "userId" = $1 and "providerId" like 'cumulus-id%' and "accountId" <> $2 limit 1`,
      [byEmail[0].id, cid],
    );
    if (other[0]) return null;
  }
  const userId = byEmail[0]?.id ?? betterAuthId();
  if (!byEmail[0]) {
    await db.query(
      `insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values ($1, $2, $3, true, now(), now())`,
      [userId, create.name.slice(0, 200), create.email],
    );
  }
  await db.query(
    `insert into "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, 'cumulus-id', $3, now(), now())`,
    [betterAuthId(), cid, userId],
  );
  return userId;
}

/**
 * The Mail tenant for a verified Cumulus://ID bearer (another product calling Mail's API with the person's access
 * token): the same Better Auth user their cookie sign-in and account events use, linked now if it isn't yet. Never
 * the cid itself, which would give the person a second, empty mailbox.
 */
export async function tenantForBearer(db: MailQuery, cid: string, person: { email: string; name: string }): Promise<string> {
  const tenantId = await tenantForCid(db, cid, person);
  if (!tenantId) throw new Error("No Mail user for that Cumulus ID");
  return tenantId;
}

async function mailboxExists(db: MailQuery, tenantId: string): Promise<boolean> {
  return (await db.query<{ tenant_id: string }>(`select tenant_id from cumulus_mail.mailboxes where tenant_id = $1 limit 1`, [tenantId])).length > 0;
}

export type HandleResult = "provisioned" | "unrouted" | "renamed" | "notified" | "duplicate" | "no-mailbox" | "ignored";

/**
 * Cancel the closed mailbox's Stripe subscription, so a deleted Cumulus ID is not billed for a mailbox nobody can
 * sign in to (or reach the billing portal of) any more. One that is already gone counts as done. The plan row
 * follows from Stripe's customer.subscription.deleted webhook, as for any cancellation.
 */
async function cancelClosedSubscription(db: MailQuery, tenantId: string, stripe: StripeClient): Promise<void> {
  const rows = await db.query<{ stripe_subscription_id: string | null; plan_status: string | null }>(
    `select stripe_subscription_id, plan_status from cumulus_mail.mailboxes where tenant_id = $1`,
    [tenantId],
  );
  const id = rows[0]?.stripe_subscription_id;
  if (!id || rows[0]?.plan_status === "canceled" || !/^sub_[A-Za-z0-9]+$/.test(id)) return;
  try {
    await stripe("DELETE", `/v1/subscriptions/${id}`, {}, { idempotencyKey: `closed-${tenantId}-${id}` });
  } catch (error) {
    if (/no such subscription|resource_missing|HTTP 404|canceled subscription/i.test(String((error as Error)?.message))) return;
    throw error;
  }
}

/** Apply one verified event to the Mail tenant of that Cumulus://ID (see tenantForCid). */
export async function handleCidEvent(
  db: MailQuery,
  e: CidEvent,
  mailDomain: string,
  options: { stripe?: StripeClient | null } = {},
): Promise<HandleResult> {
  if (e.type === "account.created") {
    const email = s(e.detail.mailAddress).toLowerCase();
    if (!email.endsWith(`@${mailDomain}`)) return "ignored";
    // The name the person gave at sign-up (Cumulus://ID sends it since 18 November), else the username.
    const name = s(e.detail.displayName) || s(e.detail.username) || email.split("@")[0]!;
    const tenantId = await tenantForCid(db, e.cid, { email, name });
    // The address is still held by an earlier Cumulus ID's Mail user: nothing is provisioned or linked for this one.
    if (!tenantId) return "ignored";
    assertTenantId(tenantId);
    await provisionMailbox(db, tenantId, { name, email, cid: `cid:${tenantId}`, plan: "Free", quotaGb: 15 });
    return "provisioned";
  }
  const tenantId = await tenantForCid(db, e.cid);
  // A deletion that overtook its account.created (a queue retry), for a cid Mail already links to a user: the
  // mailbox is made now, closed, so the late account.created finds it closed and routes nothing. Never by email: an
  // unknown cid is never linked here (that could close someone else's mailbox); it is answered "no-mailbox".
  if (e.type === "account.deleted" && tenantId && !(await mailboxExists(db, tenantId))) {
    const username = s(e.detail.username).toLowerCase();
    if (/^[a-z0-9][a-z0-9._-]{0,63}$/.test(username)) {
      assertTenantId(tenantId);
      const email = `${username}@${mailDomain}`;
      await provisionMailbox(db, tenantId, { name: username, email, cid: `cid:${tenantId}`, plan: "Free", quotaGb: 15 });
    }
  }
  if (!tenantId) return e.type === "profile.updated" ? "ignored" : "no-mailbox";
  assertTenantId(tenantId);
  if (e.type === "account.deleted") {
    if (!(await mailboxExists(db, tenantId))) return "no-mailbox";
    // Closed for good: saves, opens and domain checks never route its addresses again (publishRoutes,
    // provisionMailbox), and Mail's own sign-in sessions for it end, as do the credentials that read it
    // without a session: IMAP bridge app passwords, the calendar subscription link and attachment share links. Stored mail is kept.
    await withTransaction(db, async () => {
      await lockMailbox(db, tenantId);
      const settings = await readSettings(db, tenantId);
      if (!settings.closedAt) await writeSettings(db, tenantId, { ...settings, closedAt: e.at });
      await replaceRoutedAddresses(db, tenantId, []);
      await db.query(`update cumulus_mail.bridge_tokens set revoked_at = $2 where tenant_id = $1 and revoked_at is null`, [
        tenantId,
        new Date().toISOString(),
      ]);
      await disableFeed(db, tenantId);
      await db.query(`update cumulus_mail.share_grants set revoked = true where tenant_id = $1 and not revoked`, [tenantId]);
      // Its OpenPGP key is no longer published (WKD, in-app key lookup) for addresses that no longer receive mail.
      await db.query(`delete from cumulus_mail.wkd_keys where tenant_id = $1`, [tenantId]);
      // Nothing more goes out under its name: scheduled drafts are never released (due_at infinity keeps them out of
      // the release scan and its backfill), sent mail not yet delivered is marked done unsent, and queued outside
      // mail is dropped with its sealed copy (a row being sent right now still records its result, but is never
      // queued again for a retry).
      await db.query(`update cumulus_mail.messages set due_at = 'infinity' where tenant_id = $1 and folder = 'drafts'`, [tenantId]);
      await db.query(
        `insert into cumulus_mail.deliveries (sender_tenant, message_id)
         select m.tenant_id, m.id from cumulus_mail.messages m where m.tenant_id = $1 and m.folder = 'sent'
         on conflict do nothing`,
        [tenantId],
      );
      await db.query(
        `update cumulus_mail.outbound_queue set status = 'failed', raw = '', last_error = 'Mailbox closed.', updated_at = now()
         where tenant_id = $1 and status in ('queued', 'sending')`,
        [tenantId],
      );
    });
    // With the operator's Stripe switch on (MAIL_DELETE_STRIPE_CUSTOMER, as for the purge), billing stops too. A
    // Stripe failure throws after the mailbox is closed: Cumulus ID retries the event and this runs again.
    if (options.stripe) await cancelClosedSubscription(db, tenantId, options.stripe);
    try {
      await db.query(`delete from "session" where "userId" = $1`, [tenantId]);
    } catch {
      // Sign-in off (no Better Auth tables): nothing to end.
    }
    return "unrouted";
  }
  if (e.type === "profile.updated") {
    // A rename on Cumulus://ID renames the mailbox only while it still shows the previous name: a name the person
    // set in Mail itself (setup) is theirs and stays. Events can arrive out of order (queue retries), so one older
    // than the last applied rename is ignored.
    const name = cleanDisplayName(e.detail.displayName);
    const previous = cleanDisplayName(e.detail.previous);
    if (!name) return "ignored";
    return withTransaction(db, async (): Promise<HandleResult> => {
      await lockMailbox(db, tenantId);
      const rows = await db.query<{ display_name: string | null }>(`select display_name from cumulus_mail.mailboxes where tenant_id = $1`, [tenantId]);
      // Nobody to rename: answered as done, so a rename by someone without Mail isn't retried for an hour.
      if (!rows.length) return "ignored";
      const settings = await readSettings(db, tenantId);
      const newest = settings.renames?.at(-1);
      if (newest && newest.at >= e.at) return "ignored";
      const current = rows[0]!.display_name ? cleanDisplayName(openText(tenantId, rows[0]!.display_name)) : "";
      if ((current && current !== previous) || current === name) return "ignored";
      await db.query(`update cumulus_mail.mailboxes set display_name = $2 where tenant_id = $1`, [tenantId, sealText(tenantId, name)]);
      await writeSettings(db, tenantId, { ...settings, renames: [...(settings.renames ?? []), { from: current || previous, at: e.at }].slice(-5) });
      return "renamed";
    });
  }
  const notice = noticeFor(e);
  if (!notice) return "ignored";
  if (!(await mailboxExists(db, tenantId))) return "no-mailbox";
  const id = `cid-${(await sha256Hex(enc.encode(`${e.cid}|${e.type}|${e.at}|${JSON.stringify(e.detail)}`))).slice(0, 40)}`;
  const seen = await db.query<{ id: string }>(`select id from cumulus_mail.messages where tenant_id = $1 and id = $2 limit 1`, [tenantId, id]);
  if (seen.length) return "duplicate";
  const message: MailMessage = {
    id,
    threadId: id,
    folder: "inbox",
    from: { name: "Cumulus://ID", email: `security@${mailDomain}` },
    to: [],
    cc: [],
    subject: notice.subject,
    body: notice.body,
    at: e.at,
    unread: true,
    starred: false,
    labels: ["Security"],
  };
  await insertMessage(db, tenantId, message, null);
  return "notified";
}
