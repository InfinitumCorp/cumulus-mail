import type {
  ArchitectTask,
  Contact,
  FolderId,
  MailMessage,
  MailRule,
  Person,
} from "./model.ts";
import type { MailSettings } from "./settings.ts";
import { TenantAccessError } from "../storage/adapter.ts";
import type { Limits } from "./plans.ts";
import { isCustomFolderId } from "./folders.ts";

export type MailProfile = {
  name: string;
  email: string;
  cid: string;
  plan: string;
  quotaGb: number;
  /** Limits of the mailbox's plan (see plans.ts). Absent on profiles built outside the database. */
  limits?: Limits;
  /** Bytes stored, counted on the server. Absent on profiles built outside the database. */
  usedBytes?: number;
};

export type MailboxSnapshot = {
  me: MailProfile;
  messages: MailMessage[];
  aliases: string[];
  briefs: Record<string, string>;
  tasks: ArchitectTask[];
  contacts: Contact[];
  signature: string;
  rules: MailRule[];
  /** Mailbox preference. Missing means off, which is the default. */
  geoRouting?: boolean;
  /** Omitted by older clients. The server fills the default. */
  settings?: MailSettings;
  /**
   * Save only (client -> server): the ids of the messages the client last received from the server. A
   * message missing from `messages` is deleted only if its id is here; one the client never saw (mail that
   * arrived after it loaded) is kept. Omitted by older clients, which then replace the mailbox as before.
   */
  knownIds?: string[];
  /**
   * Load (server -> client): each message's count of server-side changes, for the messages with any
   * (migrations/0019_message_rev.sql). The client keeps it and sends it back as `knownRevs`.
   */
  revs?: Record<string, number>;
  /**
   * Save only (client -> server): the `revs` the client last received. A message the server changed since
   * (a scheduled send released, a delivery report, an IMAP move) keeps the server's version: an older tab
   * cannot undo it. Omitted by older clients, which then overwrite as before.
   */
  knownRevs?: Record<string, number>;
  /** Save only: this tab's id and the save's number (save-seq.ts). An older save from the same tab is dropped. */
  saveTab?: string;
  saveSeq?: number;
};

const FOLDERS = new Set<FolderId>(["inbox", "sent", "drafts", "archive", "trash", "quarantine"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/;

export function assertId(value: string, label: string): string {
  if (!ID.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

/** Client payloads must not carry a tenant. The session supplies it. */
export function rejectCallerTenant(input: unknown): void {
  if (!input || typeof input !== "object") return;
  if ("tenantId" in input || "tenant" in input) {
    throw new TenantAccessError("Tenant comes from the verified session");
  }
}

export function asFolder(value: unknown): FolderId {
  if (typeof value === "string" && FOLDERS.has(value as FolderId)) return value as FolderId;
  if (isCustomFolderId(value)) return value;
  throw new Error("Invalid folder");
}

export function asPeople(value: unknown): Person[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((person): person is Person => {
      if (!person || typeof person !== "object") return false;
      const row = person as { name?: unknown; email?: unknown };
      return typeof row.name === "string" && typeof row.email === "string";
    })
    .map((person) => ({
      name: person.name.slice(0, 200),
      email: person.email.trim().slice(0, 320),
    }));
}

export function fileName(value: string): string {
  const base = value.split(/[/\\]/).pop()?.replace(/[\r\n]/g, "").trim() ?? "";
  return (base || "file").slice(0, 180);
}

/** Year 10000 and later print as `+010000-…`, which Postgres reads as a time zone and refuses. */
const LAST_STORABLE_MS = Date.UTC(10_000, 0, 1) - 1;

/**
 * `value` as an ISO time a message row can hold, or `fallback` when it is not a date or lies outside
 * 1970–9999 (a sender's `Date:` header or a hand-edited backup can say anything).
 */
export function storableTime(value: unknown, fallback: Date): string {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return new Date(Number.isFinite(time) && time >= 0 && time <= LAST_STORABLE_MS ? time : fallback.getTime()).toISOString();
}
