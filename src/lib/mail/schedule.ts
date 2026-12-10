import { isDriveShareHref } from "./cloud-link.ts";
import type { MailMessage, MessageExtra } from "./model.ts";

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");
const whole = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : Number.NaN);
/** A date string (ISO, from the page). Not a number: Date.parse(12345) would read it as the year 12345. */
const dateText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));

/**
 * The extras a message may store, from a save (untrusted: any JSON) or a stored row. Fields of the wrong
 * type are dropped or stored empty, never a TypeError, so one malformed message does not fail the save.
 */
export function sanitizeExtra(extra: MessageExtra | undefined): MessageExtra | undefined {
  if (!extra || typeof extra !== "object") return undefined;
  const next: MessageExtra = {};
  if (dateText(extra.scheduleAt)) next.scheduleAt = extra.scheduleAt;
  if (dateText(extra.heldUntil)) next.heldUntil = extra.heldUntil;
  const protection = extra.protection as Partial<Record<keyof NonNullable<MessageExtra["protection"]>, unknown>> | undefined;
  if (protection && typeof protection === "object" && typeof protection.ciphertext === "string" && typeof protection.expiresAt === "string") {
    const reads = whole(protection.readsLeft);
    next.protection = {
      salt: text(protection.salt, 80),
      iv: text(protection.iv, 40),
      ciphertext: protection.ciphertext.slice(0, 200_000),
      expiresAt: protection.expiresAt.slice(0, 40),
      readsLeft: Number.isNaN(reads) ? 0 : Math.max(0, Math.min(100, reads)),
      selfDestruct: protection.selfDestruct === true,
      // 1,000,000 = MAX_ITERATIONS in protect.ts (new envelopes use 600,000; older ones 20,000).
      iterations: Math.max(1_000, Math.min(1_000_000, whole(protection.iterations) || 20_000)),
    };
  }
  if (extra.readReceipt === "requested" || extra.readReceipt === "accepted" || extra.readReceipt === "declined") {
    next.readReceipt = extra.readReceipt;
  }
  if (extra.pgp) next.pgp = true;
  if (extra.zeroAccess) next.zeroAccess = true;
  if (extra.autoReply) next.autoReply = true;
  const links = (Array.isArray(extra.cloudLinks) ? extra.cloudLinks : [])
    .filter((link) => link && typeof link === "object" && typeof link.href === "string" && isDriveShareHref(link.href))
    .slice(0, 8);
  if (links.length) {
    next.cloudLinks = links.map((link) => ({
      name: text(link.name, 180),
      size: Math.max(0, whole(link.size) || 0),
      href: link.href,
      expiresAt: text(link.expiresAt, 40),
    }));
  }
  return Object.keys(next).length ? next : undefined;
}

function cleanExtra(extra: MessageExtra): MessageExtra | undefined {
  const next: MessageExtra = {};
  if (extra.scheduleAt) next.scheduleAt = extra.scheduleAt;
  if (extra.heldUntil) next.heldUntil = extra.heldUntil;
  if (extra.protection) next.protection = extra.protection;
  if (extra.readReceipt) next.readReceipt = extra.readReceipt;
  if (extra.pgp) next.pgp = true;
  if (extra.zeroAccess) next.zeroAccess = true;
  if (extra.autoReply) next.autoReply = true;
  if (extra.cloudLinks?.length) next.cloudLinks = extra.cloudLinks;
  return Object.keys(next).length ? next : undefined;
}

function due(value: string | undefined, now: number): boolean {
  if (!value) return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && at <= now;
}

/** Move a scheduled draft to Sent, and drop an undo hold, once their time has passed. */
export function releaseDue(messages: MailMessage[], now = Date.now()): MailMessage[] {
  let changed = false;
  const next = messages.map((message) => {
    const extra = message.extra;
    if (!extra) return message;
    const scheduleDue = message.folder === "drafts" && due(extra.scheduleAt, now);
    const holdDue = due(extra.heldUntil, now);
    if (!scheduleDue && !holdDue) return message;
    changed = true;
    const updated: MessageExtra = {
      ...extra,
      scheduleAt: scheduleDue ? undefined : extra.scheduleAt,
      heldUntil: holdDue ? undefined : extra.heldUntil,
    };
    return {
      ...message,
      folder: scheduleDue ? "sent" : message.folder,
      extra: cleanExtra(updated),
    };
  });
  return changed ? next : messages;
}

export function isHeld(message: MailMessage, now = Date.now()): boolean {
  const until = message.extra?.heldUntil;
  if (!until) return false;
  const at = Date.parse(until);
  return Number.isFinite(at) && at > now;
}
