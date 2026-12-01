import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { MailboxBackup } from "./backup.ts";
import type { FactorRequest } from "./mailbox.server.ts";
import { rejectCallerTenant, type MailboxSnapshot } from "./snapshot.ts";
import { asSaveTag } from "./save-seq.ts";

function asSnapshot(input: unknown): MailboxSnapshot {
  rejectCallerTenant(input);
  if (!input || typeof input !== "object" || !Array.isArray((input as MailboxSnapshot).messages)) {
    throw new Error("Missing mailbox");
  }
  const known = (input as MailboxSnapshot).knownIds;
  if (known !== undefined && (!Array.isArray(known) || known.length > 100_000 || known.some((id) => typeof id !== "string"))) {
    throw new Error("Invalid knownIds");
  }
  const knownRevs = (input as MailboxSnapshot).knownRevs;
  if (
    knownRevs !== undefined &&
    (!knownRevs || typeof knownRevs !== "object" || Array.isArray(knownRevs) || Object.keys(knownRevs).length > 100_000 ||
      Object.values(knownRevs).some((rev) => !Number.isSafeInteger(rev) || rev < 0))
  ) {
    throw new Error("Invalid knownRevs");
  }
  const snapshot = input as MailboxSnapshot;
  asSaveTag(snapshot.saveTab, snapshot.saveSeq);
  return snapshot;
}

function asBackup(input: unknown): MailboxBackup {
  if (!input || typeof input !== "object") throw new Error("Missing backup");
  const record = { ...(input as MailboxBackup & { tenant?: string }) };
  delete record.tenantId;
  delete record.tenant;
  if (record.version !== 1 || !Array.isArray(record.messages) || !Array.isArray(record.blobs)) {
    throw new Error("Unsupported mailbox backup");
  }
  return record;
}

export const getMailbox = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { readMailboxForSession } = await import("./mailbox.server");
    return readMailboxForSession(context.userId, context.bearerToken);
  });

export const putMailbox = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(asSnapshot)
  .handler(async ({ context, data }) => {
    const { writeMailboxForSession } = await import("./mailbox.server");
    return writeMailboxForSession(context.userId, data, context.bearerToken);
  });

export const getAttachment = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { messageId?: unknown; attachmentId?: unknown };
    if (typeof value?.messageId !== "string" || typeof value.attachmentId !== "string") {
      throw new Error("Missing attachment");
    }
    return { messageId: value.messageId, attachmentId: value.attachmentId };
  })
  .handler(async ({ context, data }) => {
    const { readAttachmentForSession } = await import("./mailbox.server");
    return readAttachmentForSession(context.userId, data.messageId, data.attachmentId, context.bearerToken);
  });

export const exportMailboxBackup = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { exportMailboxForSession } = await import("./mailbox.server");
    return exportMailboxForSession(context.userId, context.bearerToken);
  });

/** "Report spam" / "Not spam": trains this mailbox's lists and votes on the sender domain's reputation. */
export const reportSpamMessage = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown): { messageId: string; verdict: "spam" | "ham" | "block" } => {
    const value = (input ?? {}) as { messageId?: unknown; verdict?: unknown };
    if (typeof value.messageId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/.test(value.messageId)) throw new Error("Invalid message id");
    if (value.verdict !== "spam" && value.verdict !== "ham" && value.verdict !== "block") throw new Error("Unknown verdict");
    return { messageId: value.messageId, verdict: value.verdict };
  })
  .handler(async ({ context, data }) => {
    const { reportSpamForSession } = await import("./mailbox.server");
    return reportSpamForSession(context.userId, data.messageId, data.verdict, context.bearerToken);
  });

const FACTOR_ACTIONS = new Set([
  "status",
  "totp-begin",
  "totp-confirm",
  "totp-verify",
  "totp-disable",
  "webauthn-register-options",
  "webauthn-register",
  "webauthn-assert-options",
  "webauthn-assert",
  "webauthn-remove",
]);

function webauthnField(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Bad security-key field");
  }
  return value;
}

/** Mailbox authenticator and security keys. */
export const secondFactor = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const value = (input ?? {}) as Record<string, unknown>;
    const action = value.action;
    if (typeof action !== "string" || !FACTOR_ACTIONS.has(action)) throw new Error("Unknown factor action");
    if (action === "totp-confirm" || action === "totp-verify" || action === "totp-disable") {
      if (typeof value.code !== "string" || value.code.length > 40) throw new Error("Missing code");
      return { action, code: value.code };
    }
    if (action === "webauthn-register") {
      return {
        action,
        name: typeof value.name === "string" ? value.name.slice(0, 80) : "",
        id: webauthnField(value.id, 512),
        clientDataJSON: webauthnField(value.clientDataJSON, 4096),
        attestationObject: webauthnField(value.attestationObject, 16_000),
      };
    }
    if (action === "webauthn-assert") {
      return {
        action,
        id: webauthnField(value.id, 512),
        clientDataJSON: webauthnField(value.clientDataJSON, 4096),
        authenticatorData: webauthnField(value.authenticatorData, 1024),
        signature: webauthnField(value.signature, 512),
      };
    }
    if (action === "webauthn-remove") return { action, id: webauthnField(value.id, 512) };
    return { action };
  })
  .handler(async ({ context, data }) => {
    const { secondFactorForSession } = await import("./mailbox.server");
    return secondFactorForSession(context.userId, data as FactorRequest, context.bearerToken);
  });

/** OpenPGP keys published for these addresses, from this server or the recipient's WKD. */
export const lookupPgpKeys = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown): { emails: string[] } => {
    const emails = (input as { emails?: unknown } | null)?.emails;
    if (!Array.isArray(emails) || emails.length > 10 || emails.some((email) => typeof email !== "string" || email.length > 320)) {
      throw new Error("Missing addresses");
    }
    return { emails };
  })
  .handler(async ({ context, data }) => {
    const { lookupPgpKeysForSession } = await import("./mailbox.server");
    return lookupPgpKeysForSession(context.userId, data.emails, context.bearerToken);
  });

/** Start Gmail or Outlook import. The provider client id is env-gated. */
export const startEasySwitch = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown): { provider: "google" | "microsoft" } => {
    const provider = (input as { provider?: unknown } | null)?.provider;
    if (provider !== "google" && provider !== "microsoft") throw new Error("Unknown provider");
    return { provider };
  })
  .handler(async ({ context, data }) => {
    const { easySwitchForSession } = await import("./mailbox.server");
    return easySwitchForSession(context.userId, data.provider, context.bearerToken);
  });

/** Account deletion: "status", "request" (starts a 7-day grace period) or "cancel". */
export const accountDeletion = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown): { action: "status" | "request" | "cancel" } => {
    const action = (input as { action?: unknown } | null)?.action;
    if (action !== "status" && action !== "request" && action !== "cancel") throw new Error("Unknown action");
    return { action };
  })
  .handler(async ({ context, data }) => {
    const { accountDeletionForSession } = await import("./mailbox.server");
    return accountDeletionForSession(context.userId, data.action, context.bearerToken);
  });

/** "Download my data": a short-lived link to one part (mbox or json), or when it is next available. */
export const requestDataExport = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown): { part: "mbox" | "json" } => {
    const part = (input as { part?: unknown } | null)?.part;
    if (part !== "mbox" && part !== "json") throw new Error("Unknown export part");
    return { part };
  })
  .handler(async ({ context, data }) => {
    const { requestDataExportForSession } = await import("./mailbox.server");
    return requestDataExportForSession(context.userId, data.part, context.bearerToken);
  });

/** Calendar subscription feed: "status", "rotate" (makes or replaces it; the URL is returned once) or "disable". */
export const calendarFeed = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown): { action: "status" | "rotate" | "disable" } => {
    const action = (input as { action?: unknown } | null)?.action;
    if (action !== "status" && action !== "rotate" && action !== "disable") throw new Error("Unknown action");
    return { action };
  })
  .handler(async ({ context, data }) => {
    const { calendarFeedForSession } = await import("./mailbox.server");
    return calendarFeedForSession(context.userId, data.action, context.bearerToken);
  });

export const importMailboxBackup = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(asBackup)
  .handler(async ({ context, data }) => {
    const { importMailboxForSession } = await import("./mailbox.server");
    return importMailboxForSession(context.userId, data, context.bearerToken);
  });

export const submitAbuseReport = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { reporter?: unknown; subjectAddress?: unknown; detail?: unknown };
    if (typeof value?.reporter !== "string" || typeof value.subjectAddress !== "string" || typeof value.detail !== "string") {
      throw new Error("Missing abuse report");
    }
    return { reporter: value.reporter, subjectAddress: value.subjectAddress, detail: value.detail };
  })
  .handler(async ({ context, data }) => {
    const { submitAbuseForSession } = await import("./mailbox.server");
    return submitAbuseForSession(context.userId, data, context.bearerToken);
  });

export const unsubscribeList = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { messageId?: unknown };
    if (typeof value?.messageId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/.test(value.messageId)) {
      throw new Error("Missing message");
    }
    return { messageId: value.messageId };
  })
  .handler(async ({ context, data }) => {
    const { unsubscribeForSession } = await import("./mailbox.server");
    return unsubscribeForSession(context.userId, data.messageId, context.bearerToken);
  });

export const createShareLink = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { messageId?: unknown; attachmentId?: unknown; ttlMs?: unknown };
    if (typeof value?.messageId !== "string" || typeof value.attachmentId !== "string") {
      throw new Error("Missing attachment");
    }
    const ttlMs = typeof value.ttlMs === "number" ? value.ttlMs : 60 * 60 * 1000;
    if (!Number.isFinite(ttlMs) || ttlMs < 1_000 || ttlMs > 7 * 24 * 60 * 60 * 1000) {
      throw new Error("Share link lifetime is out of range");
    }
    return { messageId: value.messageId, attachmentId: value.attachmentId, ttlMs };
  })
  .handler(async ({ context, data }) => {
    const { issueShareForSession } = await import("./mailbox.server");
    return issueShareForSession(context.userId, data.messageId, data.attachmentId, data.ttlMs, context.bearerToken);
  });

export const openShareLink = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { token?: unknown };
    if (typeof value?.token !== "string" || !value.token.includes(".")) throw new Error("Missing share token");
    return { token: value.token };
  })
  .handler(async ({ data }) => {
    const { openShareToken } = await import("./mailbox.server");
    return openShareToken(data.token);
  });

export const revokeShareLink = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { jti?: unknown };
    if (typeof value?.jti !== "string" || !/^[a-f0-9]{32}$/.test(value.jti)) throw new Error("Missing share id");
    return { jti: value.jti };
  })
  .handler(async ({ context, data }) => {
    const { revokeShareForSession } = await import("./mailbox.server");
    return revokeShareForSession(context.userId, data.jti, context.bearerToken);
  });

export const acceptDeliveryStatus = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { raw?: unknown };
    if (typeof value?.raw !== "string" || !value.raw.trim()) throw new Error("Missing delivery status");
    return { raw: value.raw.slice(0, 1_000_000) };
  })
  .handler(async ({ context, data }) => {
    const { acceptDsnForSession } = await import("./mailbox.server");
    return acceptDsnForSession(context.userId, data.raw, context.bearerToken);
  });

export const checkCustomDomain = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { domain?: unknown };
    if (typeof value?.domain !== "string" || !/^[a-z0-9.-]+$/.test(value.domain)) throw new Error("Missing domain");
    return { domain: value.domain };
  })
  .handler(async ({ context, data }) => {
    const { checkDomainForSession } = await import("./mailbox.server");
    return checkDomainForSession(context.userId, data.domain, context.bearerToken);
  });

export const fetchProtectedLink = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { token?: unknown };
    if (typeof value?.token !== "string" || !/^[a-f0-9]{48}$/.test(value.token)) throw new Error("Missing link");
    return { token: value.token };
  })
  .handler(async ({ data }) => {
    const { readProtectedForToken } = await import("./mailbox.server");
    return readProtectedForToken(data.token);
  });

export const burnProtectedLink = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { token?: unknown };
    if (typeof value?.token !== "string" || !/^[a-f0-9]{48}$/.test(value.token)) throw new Error("Missing link");
    return { token: value.token };
  })
  .handler(async ({ data }) => {
    const { burnProtectedForToken } = await import("./mailbox.server");
    return burnProtectedForToken(data.token);
  });

/** Stripe Checkout for a paid plan, by price lookup key (`plus_monthly`, ...). Returns the URL to open. */
export const startCheckout = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const lookupKey = (input as { lookupKey?: unknown } | null)?.lookupKey;
    if (typeof lookupKey !== "string") throw new Error("Choose a plan");
    return { lookupKey };
  })
  .handler(async ({ context, data }) => {
    const { startCheckoutForSession } = await import("./mailbox.server");
    return startCheckoutForSession(context.userId, data.lookupKey, context.bearerToken);
  });

/** Stripe Customer Portal for this mailbox (change plan, card, cancel, invoices). */
export const openBillingPortal = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { openBillingPortalForSession } = await import("./mailbox.server");
    return openBillingPortalForSession(context.userId, context.bearerToken);
  });

/** Whether Stripe is configured, so the account dialog shows billing controls only when they work. */
export const getBillingStatus = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { billingStatusForSession } = await import("./mailbox.server");
    return billingStatusForSession(context.userId, context.bearerToken);
  });

/** Server-side search: ranked message ids, 25 per page, with a cursor for the next page. */
export const searchMail = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    const data = (input ?? {}) as { query?: unknown; cursor?: unknown; folders?: unknown };
    if (typeof data.query !== "string" || data.query.length > 500) throw new Error("Enter a search");
    const cursor = typeof data.cursor === "string" && data.cursor.length <= 400 ? data.cursor : null;
    const folders = Array.isArray(data.folders) ? data.folders.filter((f): f is string => typeof f === "string").slice(0, 10) : undefined;
    return { query: data.query, cursor, folders };
  })
  .handler(async ({ context, data }) => {
    const { searchMailForSession } = await import("./mailbox.server");
    return searchMailForSession(context.userId, data, context.bearerToken);
  });

// ---------------------------------------------------------------------------
// Cumulus Drive: this mailbox's files in the shared blob storage.
// ---------------------------------------------------------------------------

/** The Drive list: every file, including trashed ones (the view filters). */
export const driveList = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { driveListForSession } = await import("./mailbox.server");
    return driveListForSession(context.userId, context.bearerToken);
  });

/** Upload one file: the bytes ride along as base64, like a composed attachment. */
export const driveUpload = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = (input ?? {}) as { name?: unknown; folder?: unknown; contentType?: unknown; dataBase64?: unknown };
    if (typeof value.dataBase64 !== "string" || !value.dataBase64) throw new Error("Missing file");
    if (value.dataBase64.length > 34 * 1024 * 1024) throw new Error("File is too large");
    return {
      name: typeof value.name === "string" ? value.name : "",
      folder: typeof value.folder === "string" ? value.folder : "",
      contentType: typeof value.contentType === "string" ? value.contentType : "",
      dataBase64: value.dataBase64,
    };
  })
  .handler(async ({ context, data }) => {
    const { driveUploadForSession } = await import("./mailbox.server");
    return driveUploadForSession(context.userId, data, context.bearerToken);
  });

/** Keep an empty Drive folder (a metadata row, no bytes). */
export const driveCreateFolder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { path?: unknown };
    if (typeof value?.path !== "string" || !value.path.trim() || value.path.length > 400) throw new Error("Name the folder");
    return { path: value.path };
  })
  .handler(async ({ context, data }) => {
    const { driveCreateFolderForSession } = await import("./mailbox.server");
    return driveCreateFolderForSession(context.userId, data.path, context.bearerToken);
  });

/** One file's bytes, for download or preview. */
export const driveDownload = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { fileId?: unknown };
    if (typeof value?.fileId !== "string") throw new Error("Missing file");
    return { fileId: value.fileId };
  })
  .handler(async ({ context, data }) => {
    const { driveDownloadForSession } = await import("./mailbox.server");
    return driveDownloadForSession(context.userId, data.fileId, context.bearerToken);
  });

/** Rename, move, star or trash one file. */
export const driveUpdate = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = (input ?? {}) as { fileId?: unknown; name?: unknown; folder?: unknown; starred?: unknown; trashed?: unknown };
    if (typeof value.fileId !== "string") throw new Error("Missing file");
    return {
      fileId: value.fileId,
      ...(typeof value.name === "string" ? { name: value.name } : {}),
      ...(typeof value.folder === "string" ? { folder: value.folder } : {}),
      ...(typeof value.starred === "boolean" ? { starred: value.starred } : {}),
      ...(typeof value.trashed === "boolean" ? { trashed: value.trashed } : {}),
    };
  })
  .handler(async ({ context, data }) => {
    const { driveUpdateForSession } = await import("./mailbox.server");
    const { fileId, ...patch } = data;
    return driveUpdateForSession(context.userId, fileId, patch, context.bearerToken);
  });

/** Delete a file for good (from the trash view). */
export const driveDelete = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((input: unknown) => {
    rejectCallerTenant(input);
    const value = input as { fileId?: unknown };
    if (typeof value?.fileId !== "string") throw new Error("Missing file");
    return { fileId: value.fileId };
  })
  .handler(async ({ context, data }) => {
    const { driveDeleteForSession } = await import("./mailbox.server");
    return driveDeleteForSession(context.userId, data.fileId, context.bearerToken);
  });

/** Empty the trash: delete every trashed file and its bytes. */
export const driveEmptyTrash = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { driveEmptyTrashForSession } = await import("./mailbox.server");
    return driveEmptyTrashForSession(context.userId, context.bearerToken);
  });

// Cumulus Meet signalling has no server functions: the meeting room polls the
// plain route src/routes/api/rtc.ts, because the requests must stay ordinary
// fetches on a strict poll cadence (src/lib/multiplayer/p2p.ts). The session
// wrappers it uses live in mailbox.server.ts (meetPollForSession and friends).
