import { AsyncLocalStorage } from "node:async_hooks";
import { getSql } from "@/lib/db";
import { takeAction } from "@/lib/rate-limit";
import { markSendVerified } from "./outbound/safety.ts";
import { DEV_USER_ID, UnauthorizedError, getSessionUser } from "@/lib/auth/verify.server";
import {
  createLocalJWKSet,
  cumulusIssuer,
  cachedCumulusJwks,
  unverifiedIssuer,
  verifyCumulusBearer,
  verifyCumulusToken,
} from "@/lib/auth/cumulus-issuer";
import { cidConfig } from "@/lib/auth/cumulus-id";
import { createStorageDriver, openTenantStorage, TenantAccessError, type StorageDriver } from "@/lib/storage";
import { bytesToBase64 } from "./bytes.ts";
import { importMailbox, exportMailbox, type MailboxBackup } from "./backup.ts";
import { createAbuseIntake } from "./abuse.ts";
import { createBounceHandler } from "./dsn.ts";
import { ensureMailbox, openMailbox, readAttachment, storeDelta, writeSnapshot } from "./mailbox.ts";
import type { MailboxDelta } from "./delta.ts";
import { withTransaction, type MailQuery } from "./query.ts";
import { assertTenantId } from "@/lib/storage/adapter";
import { mailAppHost, mailboxAddress, mailDomain } from "./domain.ts";
import { handleCidEvent, parseCidEvent, verifyCidEventSignature } from "./cid-events.ts";
import { applyWorkerBindings } from "@/lib/cloudflare-env";
import { founderProfile, isFounderTenant } from "./founder.ts";
import {
  BILLING_OFF,
  billingStatus,
  type BillingStatus,
  handleStripeEvent,
  openBillingPortal,
  parseStripeEvent,
  startCheckout,
  stripeClient,
  stripeConfig,
  verifyStripeSignature,
} from "./billing.ts";
import { resolverFromEnv } from "./authenticate.ts";
import { refreshDomainVerification } from "./domains.ts";
import { readProtectedLink, burnProtectedLink } from "./protect-store.ts";
import { lockMailbox, publishRoutes, readProfile, readRouteState, readSettings, writeSettings } from "./records.ts";
import { issueBlobShare, openBlobShare, sqlShareLedger } from "./share.ts";
import type { MailProfile, MailboxSnapshot } from "./snapshot.ts";

const globalDriver = globalThis as typeof globalThis & { __cumulusMailDriver?: StorageDriver };

/** Set while the second-factor endpoints run, so a locked mailbox can still unlock. */
const skipFactorCheck = new AsyncLocalStorage<true>();

function driver(): StorageDriver {
  globalDriver.__cumulusMailDriver ??= createStorageDriver();
  return globalDriver.__cumulusMailDriver;
}

function storageFor(tenantId: string) {
  return openTenantStorage(tenantId, driver());
}

async function database(): Promise<MailQuery> {
  const sql = await getSql();
  return {
    query: (text, params) => sql.query(text, params ?? []),
    transaction: sql.transaction?.bind(sql),
  };
}

async function tenantFromCumulusToken(token: string): Promise<string> {
  const issuer = cumulusIssuer();
  if (unverifiedIssuer(token) !== issuer) return "";
  const verifyWith = async (fresh: boolean) => {
    let jwks;
    try {
      jwks = await cachedCumulusJwks(issuer, { fresh });
    } catch {
      throw new UnauthorizedError();
    }
    const keys = createLocalJWKSet(jwks as { keys: [] });
    // A Cumulus://ID access token must be minted for this client (`aud`).
    return verifyCumulusToken(token, { issuer, keys, audience: cidConfig().clientId });
  };
  return (await verifyCumulusBearer(verifyWith, () => new UnauthorizedError())).tenantId;
}

async function sessionMailbox(
  contextUserId: string,
  bearerToken?: string,
): Promise<{ tenantId: string; profile: MailProfile; verified: boolean; factorSession: string }> {
  let resolved: { tenantId: string; profile: MailProfile; verified: boolean };
  // Which sign-in the second factor is passed for: the session (cookie sign-in) or the bearer token.
  let sessionRef = "";
  if (bearerToken && unverifiedIssuer(bearerToken) === cumulusIssuer()) {
    const cid = await tenantFromCumulusToken(bearerToken);
    assertTenantId(cid);
    // The access token carries the cid, not the address: ask Cumulus://ID who this is (which also
    // confirms the session is still live). Using the cid as the local part would publish a
    // `cid_…@` address for the mailbox.
    const { cidProfileFromTokens } = await import("@/lib/auth/cumulus-id");
    const person = await cidProfileFromTokens(cidConfig(), { accessToken: bearerToken });
    const email = (person?.email ?? "").trim().toLowerCase();
    // The address Cumulus://ID gives every account is on Mail's domain; anything else isn't a mailbox of ours.
    if (!person || person.cid !== cid || !email.endsWith(`@${mailDomain()}`)) throw new UnauthorizedError();
    // The same Mail tenant as that person's cookie sign-in and account events (tenantForCid: the Better Auth user
    // linked to the cid), never a second mailbox keyed by the cid itself.
    const { tenantForBearer } = await import("./cid-events.ts");
    const tenantId = await tenantForBearer(await database(), cid, { email, name: person.name || person.username || email.split("@")[0]! });
    assertTenantId(tenantId);
    sessionRef = `bearer:${bearerToken}`;
    resolved = {
      verified: true, // a Cumulus ID token: the identity provider verified the email
      tenantId,
      profile: {
        name: person.name || person.username || email.split("@")[0]!,
        email,
        cid: `cid:${tenantId}`,
        plan: "Free",
        quotaGb: 15,
      },
    };
  } else {
    // A Better Auth bearer (a live preview with partitioned cookies sends it in the server-function context,
    // not as a header): the same token requireUserId accepted. Without it only the cookie was looked at.
    const session = await getSessionUser(bearerToken);
    if (session) {
      if (session.id !== contextUserId) {
        const { metric } = await import("@/lib/observability/metrics");
        metric("auth.failure", { reason: "tenant_mismatch" });
        throw new TenantAccessError("Session does not match");
      }
      assertTenantId(session.id);
      sessionRef = `session:${session.sessionId ?? session.id}`;
      const email = (session.email ?? "").trim().toLowerCase();
      const address = email.includes("@") ? email : mailboxAddress(session.id);
      const name = address.split("@")[0] || "Cumulus";
      resolved = {
        verified: session.emailVerified === true,
        tenantId: session.id,
        profile: { name, email: address, cid: `cid:${session.id}`, plan: "Free", quotaGb: 15 },
      };
    } else if (contextUserId !== DEV_USER_ID) {
      throw new TenantAccessError("Tenant is not verified");
    } else {
      resolved = {
        verified: true, // the local development user (sign-in off), never a deployed copy
        tenantId: DEV_USER_ID,
        profile: { name: "Alex Reid", email: mailboxAddress("alex"), cid: "cid:alex", plan: "Free", quotaGb: 15 },
      };
    }
  }
  if (isFounderTenant(resolved.tenantId)) {
    const fixed = founderProfile(resolved.profile);
    resolved = { ...resolved, profile: { ...resolved.profile, name: fixed.name, email: fixed.email, cid: fixed.cid } };
  }
  const { factorBlocks, factorSessionKey } = await import("./factors.ts");
  const factorSession = await factorSessionKey(sessionRef || `dev:${resolved.tenantId}`);
  if (!skipFactorCheck.getStore()) {
    const { FACTOR_REQUIRED } = await import("../auth/factor-gate.ts");
    if (await factorBlocks(await database(), resolved.tenantId, factorSession)) throw new Error(FACTOR_REQUIRED);
  }
  return { ...resolved, factorSession };
}

export async function readMailboxForSession(contextUserId: string, bearerToken?: string): Promise<MailboxSnapshot> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  return openMailbox(await database(), tenantId, profile);
}

export async function writeMailboxForSession(
  contextUserId: string,
  snapshot: MailboxSnapshot,
  bearerToken?: string,
): Promise<MailboxSnapshot> {
  const { tenantId, profile, verified } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  if (verified) await markSendVerified(db, tenantId);
  return writeSnapshot(db, storageFor, tenantId, snapshot);
}

/** The change a closing tab could not finish saving (delta.ts), sent with keepalive. */
export async function writeMailboxDeltaForSession(
  contextUserId: string,
  delta: MailboxDelta,
  bearerToken?: string,
): Promise<{ ok: true }> {
  const { tenantId, profile, verified } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "delta");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  if (verified) await markSendVerified(db, tenantId);
  await storeDelta(db, storageFor, tenantId, delta);
  // The page is gone: nobody reads a snapshot back.
  return { ok: true };
}

export async function readAttachmentForSession(
  contextUserId: string,
  messageId: string,
  attachmentId: string,
  bearerToken?: string,
): Promise<{ name: string; contentType: string; dataBase64: string }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const file = await readAttachment(db, storageFor(tenantId), tenantId, messageId, attachmentId);
  if (!file) throw new TenantAccessError("Attachment not found");
  return { name: file.name, contentType: file.contentType, dataBase64: bytesToBase64(file.bytes) };
}

/** "Report spam" / "Not spam" for a message in this mailbox. The sender is read from the stored message. */
export async function reportSpamForSession(
  contextUserId: string,
  messageId: string,
  verdict: "spam" | "ham" | "block",
  bearerToken?: string,
): Promise<{ ok: true }> {
  const { blockSender, reportedMessage, reportNotSpam, reportSpam } = await import("./spam.ts");
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "spamReport");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const message = await reportedMessage(db, tenantId, messageId);
  if (!message) throw new Error("That message is not in this mailbox.");
  if (verdict === "spam") await reportSpam(db, tenantId, message.from, message.auth);
  else if (verdict === "block") await blockSender(db, tenantId, message.from);
  else await reportNotSpam(db, tenantId, message.from, message.auth);
  return { ok: true };
}

/** Account deletion: ask (7-day grace period), cancel, or see where it stands. */
export async function accountDeletionForSession(
  contextUserId: string,
  action: "status" | "request" | "cancel",
  bearerToken?: string,
): Promise<{ status: { purgeAfter: string } | null }> {
  const { cancelDeletion, deletionStatus, requestDeletion } = await import("./account-deletion.ts");
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  if (action !== "status") takeAction(tenantId, "deletion");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  if (action === "request") await requestDeletion(db, tenantId);
  if (action === "cancel") await cancelDeletion(db, tenantId);
  const status = await deletionStatus(db, tenantId);
  return { status: status && !status.cancelled ? { purgeAfter: status.purgeAfter } : null };
}

/**
 * "Download my data": a five-minute link to one part of the export, or when it is next available.
 * The session is checked here; the download route only verifies the link's signature.
 */
export async function requestDataExportForSession(
  contextUserId: string,
  part: "mbox" | "json",
  bearerToken?: string,
): Promise<{ url: string } | { retryAt: string }> {
  const { exportToken, nextExportAt } = await import("./data-export.ts");
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const next = await nextExportAt(db, tenantId, part);
  if (next) return { retryAt: next.toISOString() };
  return { url: `/api/account/export/${exportToken(tenantId, part)}` };
}

/** The download itself, for the route: the once-a-day claim, then the streamed file. */
export async function dataExportResponse(token: string): Promise<Response> {
  const { claimExport, dataJsonText, mboxStream, nextExportAt, releaseExportClaim, verifyExportToken } = await import("./data-export.ts");
  const link = verifyExportToken(token);
  if (!link) return new Response("This download link is not valid or has expired.", { status: 403 });
  const db = await database();
  const claimedAt = new Date();
  if (!(await claimExport(db, link.tenantId, link.part, claimedAt))) {
    const next = await nextExportAt(db, link.tenantId, link.part);
    const seconds = next ? Math.max(1, Math.ceil((next.getTime() - Date.now()) / 1000)) : 3600;
    return new Response("Already downloaded today.", { status: 429, headers: { "retry-after": String(seconds) } });
  }
  const day = new Date().toISOString().slice(0, 10);
  const common = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  // Build before answering; if that fails, give the day's download back so the person can retry.
  let body: string | ReadableStream<Uint8Array>;
  try {
    body = link.part === "json" ? await dataJsonText(db, link.tenantId) : await mboxStream(db, storageFor(link.tenantId), link.tenantId);
  } catch (error) {
    await releaseExportClaim(db, link.tenantId, link.part, claimedAt).catch(() => {});
    throw error;
  }
  if (link.part === "json") {
    return new Response(body, {
      headers: {
        ...common,
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="cumulus-mail-data-${day}.json"`,
      },
    });
  }
  return new Response(body, {
    headers: {
      ...common,
      "content-type": "application/mbox",
      "content-disposition": `attachment; filename="cumulus-mail-messages-${day}.mbox"`,
    },
  });
}

/** Ranked, paged search over the signed-in mailbox (encrypted word index, search.ts). */
export async function searchMailForSession(
  contextUserId: string,
  input: { query: string; cursor?: string | null; folders?: string[] },
  bearerToken?: string,
): Promise<import("./search.ts").SearchPage> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { searchMessages } = await import("./search.ts");
  return searchMessages(db, tenantId, input.query, { cursor: input.cursor, folders: input.folders, limit: 25 });
}

/** Calendar subscription feed: status, make or rotate (returns the URL, once), or turn off. */
export async function calendarFeedForSession(
  contextUserId: string,
  action: "status" | "rotate" | "disable",
  bearerToken?: string,
): Promise<{ enabled: boolean; url?: string }> {
  const { disableFeed, feedStatus, rotateFeed } = await import("./calendar-feed.ts");
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  if (action === "rotate") {
    const token = await rotateFeed(db, tenantId);
    return { enabled: true, url: `/api/calendar/${token}.ics` };
  }
  if (action === "disable") await disableFeed(db, tenantId);
  return { enabled: (await feedStatus(db, tenantId)).enabled };
}

/** The feed itself, for the route. 404 for an unknown token, exactly as for no feed. */
export async function calendarFeedResponse(token: string): Promise<Response> {
  const { feedIcs, feedTenant } = await import("./calendar-feed.ts");
  const db = await database();
  const tenantId = await feedTenant(db, token);
  if (!tenantId) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  const settings = await readSettings(db, tenantId);
  const profile = await readProfile(db, tenantId);
  return new Response(feedIcs(settings.events ?? [], `${profile?.name ?? "Cumulus"} — Cumulus://Mail`), {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": 'inline; filename="calendar.ics"',
      // Private: a shared cache must never hand one person's calendar to another.
      "cache-control": "private, max-age=300",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

export async function exportMailboxForSession(contextUserId: string, bearerToken?: string): Promise<MailboxBackup> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "export");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  return exportMailbox(db, storageFor(tenantId), tenantId);
}

export async function importMailboxForSession(
  contextUserId: string,
  backup: MailboxBackup,
  bearerToken?: string,
): Promise<MailboxSnapshot> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "import");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  return importMailbox(db, storageFor, tenantId, backup);
}

export async function unsubscribeForSession(
  contextUserId: string,
  messageId: string,
  bearerToken?: string,
): Promise<import("./unsubscribe.ts").UnsubscribeResult> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "unsubscribe");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { unsubscribeMessage } = await import("./unsubscribe.ts");
  return unsubscribeMessage(db, tenantId, messageId);
}

export async function submitAbuseForSession(
  contextUserId: string,
  report: { reporter: string; subjectAddress: string; detail: string },
  bearerToken?: string,
): Promise<{ id: string; suppressed: true }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "abuseReport");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  return createAbuseIntake(db, tenantId).submit(report);
}

export async function issueShareForSession(
  contextUserId: string,
  messageId: string,
  attachmentId: string,
  ttlMs: number,
  bearerToken?: string,
): Promise<{ token: string; exp: number }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "share");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const rows = await db.query<{ object_key: string }>(
    `select object_key from cumulus_mail.attachments where tenant_id = $1 and message_id = $2 and id = $3`,
    [tenantId, messageId, attachmentId],
  );
  const blobId = rows[0]?.object_key;
  if (!blobId) throw new TenantAccessError("Attachment not found");
  return issueBlobShare(db, tenantId, blobId, ttlMs);
}

export async function openShareToken(token: string): Promise<{ name: string; contentType: string; dataBase64: string }> {
  const db = await database();
  const opened = await openBlobShare(db, async (tenantId, blobId) => {
    const file = await storageFor(tenantId).get(blobId);
    return file?.body ?? null;
  }, token);
  const rows = await db.query<{ name: string; content_type: string }>(
    `select name, content_type from cumulus_mail.attachments where tenant_id = $1 and object_key = $2`,
    [opened.tenantId, opened.blobId],
  );
  const row = rows[0];
  if (!row) throw new TenantAccessError("Attachment not found");
  return { name: row.name, contentType: row.content_type, dataBase64: bytesToBase64(opened.body) };
}

export async function revokeShareForSession(
  contextUserId: string,
  jti: string,
  bearerToken?: string,
): Promise<{ revoked: true }> {
  const { tenantId } = await sessionMailbox(contextUserId, bearerToken);
  await sqlShareLedger(await database()).revoke(jti, tenantId);
  return { revoked: true };
}

export async function acceptDsnForSession(
  contextUserId: string,
  raw: string,
  bearerToken?: string,
): Promise<{ accepted: number }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const receipts = await createBounceHandler(db, tenantId).accept(raw);
  return { accepted: receipts.length };
}

export async function checkDomainForSession(
  contextUserId: string,
  domain: string,
  bearerToken?: string,
): Promise<{ verified: boolean; txtName: string; txtValue: string }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "domainCheck");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const settings = await readSettings(db, tenantId);
  const current = settings.domains.find((item) => item.domain === domain);
  if (!current) throw new Error("Add that domain in the account panel first.");
  const resolver = resolverFromEnv();
  const checked = await refreshDomainVerification({ ...settings, domains: [current] }, resolver);
  const verified = checked.domains[0]?.verified === true;
  if (verified) {
    // The domain may have changed hands: a former owner whose record is gone stops routing it, so this
    // mailbox's aliases and catch-all on it are published below instead of being skipped as taken.
    const { readTxt, releaseStaleDomainHolders } = await import("./domain-handover.ts");
    const txt = await readTxt(resolver, current.txtName);
    if (txt?.some((row) => row.includes(current.txtValue))) await releaseStaleDomainHolders(db, tenantId, domain, txt);
  }
  // Under the row lock (the DNS lookup above is not): record the result on the stored settings as they are now,
  // then re-publish routes from what is verified. A domain that stopped verifying stops routing its aliases and
  // catch-all; one that verifies again routes them again; a closed mailbox routes nothing.
  await withTransaction(db, async () => {
    await lockMailbox(db, tenantId);
    const fresh = await readSettings(db, tenantId);
    await writeSettings(db, tenantId, {
      ...fresh,
      domains: fresh.domains.map((item) => (item.domain === domain && item.txtValue === current.txtValue ? { ...item, verified } : item)),
    });
    const state = await readRouteState(db, tenantId);
    if (state) await publishRoutes(db, tenantId, state);
  });
  return { verified, txtName: current.txtName, txtValue: current.txtValue };
}

export async function readProtectedForToken(token: string): Promise<{
  envelope: NonNullable<import("./model.ts").MessageExtra["protection"]>;
  readsLeft: number;
  selfDestruct: boolean;
  expiresAt: string;
}> {
  const view = await readProtectedLink(await database(), token);
  return {
    envelope: view.envelope,
    readsLeft: view.readsLeft,
    selfDestruct: view.selfDestruct,
    expiresAt: view.expiresAt,
  };
}

export async function burnProtectedForToken(token: string): Promise<{ burned: true }> {
  await burnProtectedLink(await database(), token);
  return { burned: true };
}

/**
 * POST /api/cid-events: an account event from Cumulus://ID (see cid-events.ts). Answers 401 for a
 * missing or wrong signature, 400 for a malformed or stale event, and 200 otherwise.
 */
export async function receiveCidEvent(body: string, signature: string | null): Promise<{ status: number; result?: string }> {
  applyWorkerBindings();
  const secret = process.env.CID_EVENTS_SECRET?.trim() ?? "";
  if (!secret) return { status: 404 };
  if (body.length > 16_384 || !(await verifyCidEventSignature(secret, body, signature))) return { status: 401 };
  const event = parseCidEvent(body);
  // Signed events older than a day are refused, so a captured request can't be replayed later.
  if (!event || Math.abs(Date.now() - Date.parse(event.at)) > 24 * 60 * 60 * 1000) return { status: 400 };
  const stripe = event.type === "account.deleted" ? await (await import("./account-deletion.ts")).deletionStripe() : null;
  const result = await handleCidEvent(await database(), event, mailDomain(), { stripe });
  // A notice that arrives before its account.created (events can be delivered out of order): ask the
  // sender to try again shortly (Cumulus://ID retries from its queue), unless the event is old.
  if (result === "no-mailbox" && Date.now() - Date.parse(event.at) < 60 * 60 * 1000) return { status: 409, result };
  return { status: 200, result };
}

/** Where Stripe sends people back: `BILLING_RETURN_URL`, else this app's own origin. */
function billingReturnUrl(): string {
  const configured = process.env.BILLING_RETURN_URL?.trim() || process.env.BETTER_AUTH_URL?.trim();
  return configured ? `${configured.replace(/\/+$/, "")}/` : `https://${mailAppHost()}/`;
}

function billingStripe() {
  const config = stripeConfig();
  if (!config) throw new Error("Billing is not set up yet.");
  return stripeClient(config.secretKey);
}

export async function startCheckoutForSession(
  contextUserId: string,
  lookupKey: unknown,
  bearerToken?: string,
): Promise<{ url: string }> {
  const stripe = billingStripe();
  const { tenantId } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "billing");
  return startCheckout(await database(), stripe, { tenantId, lookupKey, returnUrl: billingReturnUrl() });
}

/** Whether billing is on, and whether this mailbox already pays (then only Manage billing is offered). */
export async function billingStatusForSession(contextUserId: string, bearerToken?: string): Promise<BillingStatus> {
  if (!stripeConfig()) return BILLING_OFF;
  const { tenantId } = await sessionMailbox(contextUserId, bearerToken);
  return billingStatus(await database(), tenantId);
}

export async function openBillingPortalForSession(contextUserId: string, bearerToken?: string): Promise<{ url: string }> {
  const stripe = billingStripe();
  const { tenantId } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "billing");
  return openBillingPortal(await database(), stripe, { tenantId, returnUrl: billingReturnUrl() });
}

/** Stripe webhook: verify the signature over the raw body, then apply the event once. */
export async function receiveStripeWebhook(payload: string, signature: string | null): Promise<Response> {
  const config = stripeConfig();
  if (!config?.webhookSecret) return new Response("Billing is not set up", { status: 503 });
  let event;
  try {
    verifyStripeSignature(payload, signature, config.webhookSecret);
    event = parseStripeEvent(payload);
  } catch {
    return new Response("Invalid signature", { status: 400 });
  }
  try {
    const outcome = await handleStripeEvent(await database(), event, stripeClient(config.secretKey));
    return Response.json({ received: true, outcome });
  } catch (error) {
    console.error("[billing] webhook failed", event.type, error instanceof Error ? error.message : error);
    // 500 makes Stripe retry; the event id was released.
    return new Response("Webhook processing failed", { status: 500 });
  }
}

export type FactorRequest =
  | { action: "status" }
  | { action: "totp-begin" }
  | { action: "totp-confirm"; code: string }
  | { action: "totp-verify"; code: string }
  | { action: "totp-disable"; code: string }
  | { action: "webauthn-register-options" }
  | { action: "webauthn-register"; name: string; id: string; clientDataJSON: string; attestationObject: string }
  | { action: "webauthn-assert-options" }
  | { action: "webauthn-assert"; id: string; clientDataJSON: string; authenticatorData: string; signature: string }
  | { action: "webauthn-remove"; id: string };

async function factorOrigin(): Promise<string> {
  const { getRequest } = await import("@tanstack/react-start/server");
  const { factorOriginFor } = await import("../auth/webauthn.ts");
  return factorOriginFor(mailAppHost(), getRequest() ?? undefined);
}

export type FactorResult =
  | { totp: boolean; pending: boolean; credentials: Array<{ id: string; name: string }>; satisfied: boolean }
  | { secret: string; otpauth: string }
  | { recoveryCodes: string[] }
  | { ok: true }
  | { challenge: string; rpId: string; userId: string; userName: string }
  | { id: string }
  | { challenge: string; rpId: string; credentialIds: string[] };

/** Authenticator and security keys for this mailbox. Not gated by the factor, so a locked mailbox can still unlock. */
export async function secondFactorForSession(
  contextUserId: string,
  request: FactorRequest,
  bearerToken?: string,
): Promise<FactorResult> {
  return skipFactorCheck.run(true, () => secondFactorUnlocked(contextUserId, request, bearerToken));
}

async function secondFactorUnlocked(
  contextUserId: string,
  request: FactorRequest,
  bearerToken?: string,
): Promise<FactorResult> {
  const { tenantId, profile, factorSession } = await sessionMailbox(contextUserId, bearerToken);
  if (request.action !== "status") takeAction(tenantId, "factor");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const factors = await import("./factors.ts");
  // A locked session may only check in. Enrolling a factor or removing one needs an unlocked session:
  // otherwise a stolen session could add its own key (which unlocked it) or remove the owner's.
  if (!factors.UNLOCK_ACTIONS.has(request.action) && (await factors.factorBlocks(db, tenantId, factorSession))) {
    const { FACTOR_REQUIRED } = await import("../auth/factor-gate.ts");
    throw new Error(FACTOR_REQUIRED);
  }
  const origin = await factorOrigin();
  const host = mailAppHost();
  switch (request.action) {
    case "status":
      return factors.factorStatus(db, tenantId, factorSession);
    case "totp-begin":
      return factors.beginTotp(db, tenantId, profile.email);
    case "totp-confirm":
      return factors.confirmTotp(db, tenantId, request.code, factorSession);
    case "totp-verify":
      await factors.verifyTotp(db, tenantId, request.code, factorSession);
      return { ok: true as const };
    case "totp-disable":
      await factors.disableTotp(db, tenantId, request.code);
      return { ok: true as const };
    case "webauthn-register-options":
      return factors.beginRegistration(db, tenantId, origin, host, profile.email);
    case "webauthn-register":
      return factors.finishRegistration(db, tenantId, origin, host, request.name, {
        id: request.id,
        clientDataJSON: request.clientDataJSON,
        attestationObject: request.attestationObject,
      }, factorSession);
    case "webauthn-assert-options":
      return factors.beginAssertion(db, tenantId, origin, host);
    case "webauthn-assert":
      await factors.finishAssertion(db, tenantId, origin, host, request, factorSession);
      return { ok: true as const };
    case "webauthn-remove":
      await factors.removeCredential(db, tenantId, request.id);
      return { ok: true as const };
    default:
      throw new Error("Unknown factor action");
  }
}

/** Public keys for these recipients: this server's WKD first, then theirs. Misses are omitted. */
export async function lookupPgpKeysForSession(
  contextUserId: string,
  emails: string[],
  bearerToken?: string,
): Promise<{ keys: Record<string, string> }> {
  const { tenantId } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "pgpLookup");
  const db = await database();
  const { fetchWkdKey, splitAddress, wkdLocalHash } = await import("./pgp-keys.ts");
  const { validEmail } = await import("./logic.ts");
  const keys: Record<string, string> = {};
  await Promise.all(
    emails.slice(0, 10).map(async (email) => {
      const normalized = email.trim().toLowerCase();
      if (!validEmail(normalized)) return;
      const parts = splitAddress(normalized);
      if (parts) {
        const rows = await db.query<{ public_key: string }>(
          `select public_key from cumulus_mail.wkd_keys where domain = $1 and local_hash = $2 limit 1`,
          [parts.domain, await wkdLocalHash(parts.local)],
        );
        if (rows[0]?.public_key) {
          keys[normalized] = rows[0].public_key;
          return;
        }
      }
      const { lookupDirectoryKey } = await import("./id-directory.ts");
      const fromId = await lookupDirectoryKey(normalized);
      if (fromId) {
        keys[normalized] = fromId;
        return;
      }
      const remote = await fetchWkdKey(normalized);
      if (remote) keys[normalized] = remote;
    }),
  );
  return { keys };
}

export async function easySwitchForSession(
  contextUserId: string,
  provider: "google" | "microsoft",
  bearerToken?: string,
): Promise<{ configured: false } | { configured: true; url: string }> {
  const { tenantId } = await sessionMailbox(contextUserId, bearerToken);
  const { authorizeUrl, importConfigured, importState } = await import("./easy-switch.ts");
  if (!importConfigured(provider)) return { configured: false };
  const secret = process.env.MAIL_BLOB_KEY?.trim();
  if (!secret) throw new Error("MAIL_BLOB_KEY is not set");
  return { configured: true, url: authorizeUrl(provider, mailAppHost(), importState(provider, tenantId, secret)) };
}

/**
 * GET /api/import/<provider>/callback: the provider sent the person back with a code. The state must
 * name this provider and the mailbox signed in now; the newest messages (20) land in the inbox,
 * labelled "Imported". A message imported before is left as the person has it now (read, moved,
 * starred), so finishing the same import twice adds nothing.
 */
export async function easySwitchCallbackForSession(
  contextUserId: string,
  input: { provider: string; code: string | null; state: string | null },
  bearerToken?: string,
): Promise<{ imported: number }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "import");
  const secret = process.env.MAIL_BLOB_KEY?.trim();
  if (!secret) throw new Error("MAIL_BLOB_KEY is not set");
  const { importFromProvider } = await import("./easy-switch.ts");
  const { messages } = await importFromProvider({ ...input, sessionTenantId: tenantId, secret, appHost: mailAppHost() });
  if (!messages.length) return { imported: 0 };
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const existing = await db.query<{ id: string }>(
    `select id from cumulus_mail.messages where tenant_id = $1 and id = any($2::text[])`,
    [tenantId, messages.map((message) => message.id)],
  );
  const known = new Set(existing.map((row) => row.id));
  const fresh = messages.filter((message) => !known.has(message.id));
  if (!fresh.length) return { imported: 0 };
  await storeDelta(db, storageFor, tenantId, { base: {}, upsert: fresh, remove: [] });
  return { imported: fresh.length };
}

// ---------------------------------------------------------------------------
// Cumulus Drive (src/lib/suite/drive-store.ts): files this mailbox stores in
// the shared blob storage. Every call runs through the mailbox session, so a
// file is only ever read or written by the tenant that owns it.
// ---------------------------------------------------------------------------

export async function driveListForSession(contextUserId: string, bearerToken?: string) {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { listDriveFiles } = await import("../suite/drive-store.ts");
  return listDriveFiles(db, tenantId);
}

export async function driveUploadForSession(
  contextUserId: string,
  upload: { name?: unknown; folder?: unknown; contentType?: unknown; dataBase64?: unknown },
  bearerToken?: string,
) {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "driveUpload");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { putDriveFile } = await import("../suite/drive-store.ts");
  const { storageEnforced } = await import("./inbound.ts");
  return putDriveFile(db, storageFor(tenantId), tenantId, upload ?? {}, {
    enforceStorage: storageEnforced(process.env.MAIL_ENFORCE_STORAGE),
  });
}

export async function driveDownloadForSession(
  contextUserId: string,
  fileId: string,
  bearerToken?: string,
): Promise<{ name: string; contentType: string; dataBase64: string }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { readDriveFile } = await import("../suite/drive-store.ts");
  const file = await readDriveFile(db, storageFor(tenantId), tenantId, fileId);
  return { name: file.name, contentType: file.contentType, dataBase64: bytesToBase64(file.bytes) };
}

export async function driveUpdateForSession(
  contextUserId: string,
  fileId: string,
  patch: { name?: unknown; folder?: unknown; starred?: unknown; trashed?: unknown },
  bearerToken?: string,
) {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { updateDriveFile } = await import("../suite/drive-store.ts");
  return updateDriveFile(db, tenantId, fileId, patch ?? {});
}

export async function driveDeleteForSession(contextUserId: string, fileId: string, bearerToken?: string): Promise<{ ok: true }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { deleteDriveFile } = await import("../suite/drive-store.ts");
  await deleteDriveFile(db, storageFor(tenantId), tenantId, fileId);
  return { ok: true };
}

export async function driveEmptyTrashForSession(contextUserId: string, bearerToken?: string): Promise<{ deleted: number }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { emptyDriveTrash } = await import("../suite/drive-store.ts");
  return { deleted: await emptyDriveTrash(db, storageFor(tenantId), tenantId) };
}

// ---------------------------------------------------------------------------
// Cumulus Meet signalling (src/lib/meet/signaling.ts): the roster and WebRTC
// signals for a full-mesh meeting. Media never passes through here.
// ---------------------------------------------------------------------------

export async function meetPollForSession(
  contextUserId: string,
  query: { room?: unknown; peer?: unknown; name?: unknown; since?: unknown },
  bearerToken?: string,
) {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "meetPoll");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { cleanPeer, cleanRoom, pollRoom } = await import("../meet/signaling.ts");
  const room = cleanRoom(query?.room);
  const peer = cleanPeer(query?.peer);
  if (!room || !peer) throw new Error("Bad meeting request");
  // A signal id (bigserial): a fraction or a number past 2^53 failed the bigint comparison with a 500.
  const since = Number(query?.since);
  return pollRoom(db, tenantId, room, peer, String(query?.name ?? ""), Number.isSafeInteger(since) && since > 0 ? since : 0);
}

export async function meetSignalForSession(contextUserId: string, body: unknown, bearerToken?: string): Promise<{ ok: true }> {
  const { tenantId, profile } = await sessionMailbox(contextUserId, bearerToken);
  takeAction(tenantId, "meetSignal");
  const db = await database();
  await ensureMailbox(db, tenantId, profile);
  const { cleanSignal, postSignal } = await import("../meet/signaling.ts");
  const signal = cleanSignal(body);
  if (!signal) throw new Error("Bad signal");
  await postSignal(db, tenantId, signal);
  return { ok: true };
}

export async function meetLeaveForSession(
  contextUserId: string,
  body: { room?: unknown; peer?: unknown },
  bearerToken?: string,
): Promise<{ ok: true }> {
  const { tenantId } = await sessionMailbox(contextUserId, bearerToken);
  const db = await database();
  const { cleanPeer, cleanRoom, leaveRoom } = await import("../meet/signaling.ts");
  const room = cleanRoom(body?.room);
  const peer = cleanPeer(body?.peer);
  if (room && peer) await leaveRoom(db, tenantId, room, peer);
  return { ok: true };
}
