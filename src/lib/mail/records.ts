import { assertStillNewest, type SaveTag } from "./save-seq.ts";
import type { ArchitectTask, Attachment, Contact, GeoAnnotation, MailMessage, MailRule, MessageExtra, Person } from "./model.ts";
import { assertTenantId } from "../storage/adapter.ts";
import { syncUidsForMailbox } from "./bridge/uids.ts";
import { mailDomain } from "./domain.ts";
import { addressBlind, findOwnerOfAddress, findTenantByAddress, ownsAddressOutright, replaceRoutedAddresses } from "./directory.ts";
import { blindIndex, openText, sealText } from "./field-crypto.ts";
import { messageSnippet } from "./logic.ts";
import { indexMessageWords } from "./search.ts";
import { catchAllAddress } from "./routing.ts";
import { sanitizeExtra } from "./schedule.ts";
import { cleanGroups } from "./groups.ts";
import { acceptMailboxKey } from "./pgp-keys.ts";
import { mailboxAddresses, publishMailboxKey } from "./wkd.ts";
import { defaultSettings, keepServerNotes, keptDisplayName, keepVerified, sanitizeSettings, type MailSettings } from "./settings.ts";
import { assertId, asFolder, asPeople, type MailProfile, type MailboxSnapshot } from "./snapshot.ts";
import type { MailQuery } from "./query.ts";
import { withTransaction } from "./query.ts";
import { limitsFor, planLabel } from "./plans.ts";
import { ownershipTxt, withOwnershipTxt } from "./domain-ownership.ts";

type MessageRow = {
  id: string;
  thread_id: string;
  folder: string;
  from_name: string;
  from_email: string;
  to_json: string;
  cc_json: string;
  subject: string;
  body: string;
  sent_at: string;
  unread: boolean;
  starred: boolean;
  labels_json: string;
  snooze_until: string | null;
  delivery_json: string | null;
  raw_key: string | null;
  auth_json: string | null;
  snippet_enc: string | null;
  headers_enc: string | null;
  geo_json: string | null;
  extras_enc: string | null;
};

type AttachmentRow = {
  id: string;
  message_id: string;
  name: string;
  size: number;
  content_type: string;
  sha256: string;
  object_key: string;
};

export type StoredAttachment = Attachment & { objectKey: string };

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function storedText(tenantId: string, value: string | null): string {
  return openText(tenantId, value);
}

function asGeo(value: unknown): GeoAnnotation | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as { country?: unknown; categories?: unknown };
  const country = typeof row.country === "string" && row.country.trim() ? row.country.trim().slice(0, 32) : null;
  const categories = Array.isArray(row.categories)
    ? [
        ...new Set(
          row.categories
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim().slice(0, 64))
            .filter(Boolean),
        ),
      ].slice(0, 32)
    : [];
  return { country, categories };
}

export function rowToMessage(row: MessageRow, attachments: Attachment[], tenantId: string): MailMessage {
  const headersRaw = row.headers_enc ? storedText(tenantId, row.headers_enc) : "";
  const headers = headersRaw ? parseJson<Record<string, string>>(headersRaw, {}) : undefined;
  const geo = row.geo_json ? asGeo(parseJson(openText(tenantId, row.geo_json), null)) : undefined;
  const extraRaw = row.extras_enc ? storedText(tenantId, row.extras_enc) : "";
  const extra = extraRaw ? sanitizeExtra(parseJson<MessageExtra>(extraRaw, {})) : undefined;
  return {
    id: row.id,
    threadId: row.thread_id,
    folder: asFolder(row.folder),
    from: { name: storedText(tenantId, row.from_name), email: storedText(tenantId, row.from_email) },
    to: asPeople(parseJson<Person[]>(storedText(tenantId, row.to_json), [])),
    cc: asPeople(parseJson<Person[]>(storedText(tenantId, row.cc_json), [])),
    subject: storedText(tenantId, row.subject),
    body: storedText(tenantId, row.body),
    at: row.sent_at,
    unread: row.unread === true,
    starred: row.starred === true,
    labels: parseJson<string[]>(row.labels_json, []).filter((label) => typeof label === "string"),
    attachments: attachments.length ? attachments : undefined,
    delivery: row.delivery_json ? parseJson(storedText(tenantId, row.delivery_json), undefined) : undefined,
    snoozeUntil: row.snooze_until ?? undefined,
    auth: row.auth_json ? parseJson(openText(tenantId, row.auth_json), undefined) : undefined,
    headers,
    ...(geo ? { geo } : {}),
    extra,
  };
}

export async function loadAttachmentMap(db: MailQuery, tenantId: string): Promise<Map<string, StoredAttachment[]>> {
  assertTenantId(tenantId);
  const rows = await db.query<AttachmentRow>(
    `select id, message_id, name, size, content_type, sha256, object_key
     from cumulus_mail.attachments where tenant_id = $1`,
    [tenantId],
  );
  const map = new Map<string, StoredAttachment[]>();
  for (const row of rows) {
    const file: StoredAttachment = {
      id: row.id,
      name: row.name,
      size: Number(row.size),
      contentType: row.content_type,
      sha256: row.sha256,
      objectKey: row.object_key,
    };
    const list = map.get(row.message_id) ?? [];
    list.push(file);
    map.set(row.message_id, list);
  }
  return map;
}

/**
 * Bytes this mailbox stores, summed in the database (docs/plans.md step 3): attachment sizes plus the
 * stored (sealed) message text. Raw .eml copies in blob storage are not in the database and are not
 * counted. Shown, not enforced.
 */
export async function storageUsedBytes(db: MailQuery, tenantId: string): Promise<number> {
  assertTenantId(tenantId);
  const rows = await db.query<{ files: string | number | null; text: string | number | null }>(
    `select
       ((select coalesce(sum(size), 0) from cumulus_mail.attachments where tenant_id = $1)
        + (select coalesce(sum(size), 0) from cumulus_mail.drive_files where tenant_id = $1)) as files,
       (select coalesce(sum(
          octet_length(subject) + octet_length(body) + octet_length(to_json) + octet_length(cc_json)
          + coalesce(octet_length(headers_enc), 0) + coalesce(octet_length(extras_enc), 0)
          + coalesce(octet_length(geo_json), 0)
          + coalesce(octet_length(snippet_enc), 0)
        ), 0) from cumulus_mail.messages where tenant_id = $1) as text`,
    [tenantId],
  );
  const row = rows[0];
  return Number(row?.files ?? 0) + Number(row?.text ?? 0);
}

export async function readSnapshot(db: MailQuery, tenantId: string): Promise<MailboxSnapshot> {
  assertTenantId(tenantId);
  const boxes = await db.query<{
    address: string;
    display_name: string;
    cid: string;
    plan: string;
    quota_gb: number;
    signature: string;
    settings_enc: string | null;
    plan_id: string;
    plan_status: string;
    geo_routing: boolean;
  }>(
    `select address, display_name, cid, plan, quota_gb, signature, settings_enc, plan_id, plan_status, geo_routing
     from cumulus_mail.mailboxes where tenant_id = $1`,
    [tenantId],
  );
  const box = boxes[0];
  if (!box) throw new Error("Mailbox not found");
  const attachments = await loadAttachmentMap(db, tenantId);
  const messages = await db.query<MessageRow>(
    `select id, thread_id, folder, from_name, from_email, to_json, cc_json, subject, body, sent_at,
            unread, starred, labels_json, snooze_until, delivery_json, raw_key, auth_json,
            snippet_enc, headers_enc, extras_enc, geo_json
     from cumulus_mail.messages where tenant_id = $1`,
    [tenantId],
  );
  const aliases = await db.query<{ address: string }>(
    `select address from cumulus_mail.aliases where tenant_id = $1 order by address`,
    [tenantId],
  );
  const contacts = await db.query<Contact & { note: string; private_enc: string | null }>(
    `select id, name, email, org, note, private_enc from cumulus_mail.contacts where tenant_id = $1`,
    [tenantId],
  );
  const tasks = await db.query<{ id: string; title: string; detail: string; done: boolean; message_id: string | null }>(
    `select id, title, detail, done, message_id from cumulus_mail.tasks where tenant_id = $1`,
    [tenantId],
  );
  const rules = await db.query<{ id: string; from_match: string; action: string; label: string | null }>(
    `select id, from_match, action, label from cumulus_mail.rules where tenant_id = $1`,
    [tenantId],
  );
  const briefs = await db.query<{ brief_key: string; body: string }>(
    `select brief_key, body from cumulus_mail.briefs where tenant_id = $1`,
    [tenantId],
  );
  const briefMap: Record<string, string> = {};
  for (const brief of briefs) briefMap[brief.brief_key] = brief.body;
  const revs = await readServerRevs(db, tenantId);
  return {
    revs,
    me: {
      name: openText(tenantId, box.display_name),
      email: openText(tenantId, box.address),
      cid: box.cid,
      plan: planLabel(box.plan_id, box.plan_status),
      quotaGb: limitsFor(box.plan_id, box.plan_status).quotaGb,
      limits: limitsFor(box.plan_id, box.plan_status),
      usedBytes: await storageUsedBytes(db, tenantId),
    },
    messages: messages.map((row) =>
      rowToMessage(
        row,
        (attachments.get(row.id) ?? []).map(({ objectKey: _objectKey, ...file }) => file),
        tenantId,
      ),
    ),
    aliases: aliases.map((row) => openText(tenantId, row.address)).sort(),
    briefs: briefMap,
    tasks: tasks.map((task) => ({
      id: task.id,
      title: task.title,
      detail: task.detail,
      done: task.done === true,
      messageId: task.message_id ?? undefined,
    })),
    signature: openText(tenantId, box.signature),
    geoRouting: box.geo_routing === true,
    rules: rules
      .filter((rule) => rule.action === "star" || rule.action === "archive" || rule.action === "label")
      .map((rule) => ({
        id: rule.id,
        from: rule.from_match,
        action: rule.action as MailRule["action"],
        label: rule.label ?? undefined,
      })),
    settings: parseSettings(tenantId, box.settings_enc),
    contacts: contacts.map((contact) => ({
      id: contact.id,
      name: contact.name,
      email: contact.email,
      org: contact.org,
      note: contact.note,
      ...openPrivate(tenantId, contact.private_enc),
    })),
  };
}

export async function previousRawKeys(db: MailQuery, tenantId: string): Promise<Map<string, string | null>> {
  const rows = await db.query<{ id: string; raw_key: string | null }>(
    `select id, raw_key from cumulus_mail.messages where tenant_id = $1`,
    [tenantId],
  );
  return new Map(rows.map((row) => [row.id, row.raw_key]));
}

/**
 * Each message's count of server-side changes (migrations/0019_message_rev.sql), only those above 0.
 * Sent to the client with the snapshot and back with each save (`knownRevs`).
 */
export async function readServerRevs(db: MailQuery, tenantId: string): Promise<Record<string, number>> {
  const rows = await db.query<{ id: string; server_rev: number | string }>(
    `select id, server_rev from cumulus_mail.messages where tenant_id = $1 and server_rev > 0`,
    [tenantId],
  );
  const revs: Record<string, number> = {};
  for (const row of rows) revs[row.id] = Number(row.server_rev);
  return revs;
}

/**
 * The plaintext values insertMessage writes for a message, before sealing, in one place. Two messages
 * with the same values are stored identically, which is how a full save knows it can leave a row alone
 * (replaceMailboxContents `previous`).
 */
function messagePlain(message: MailMessage) {
  const subject = message.subject.slice(0, 500);
  const body = message.body;
  const snippet = messageSnippet(body).slice(0, 180);
  const fromEmail = message.from.email.slice(0, 320);
  const headerJson = message.headers ? JSON.stringify(message.headers).slice(0, 32_000) : "";
  const extra = sanitizeExtra(message.extra);
  return {
    threadId: message.threadId,
    folder: asFolder(message.folder),
    fromName: message.from.name.slice(0, 200),
    fromEmail,
    to: JSON.stringify(message.to),
    cc: JSON.stringify(message.cc),
    subject,
    body,
    at: message.at,
    unread: message.unread,
    starred: message.starred,
    labels: JSON.stringify(message.labels),
    snoozeUntil: message.snoozeUntil ?? null,
    delivery: message.delivery ? JSON.stringify(message.delivery) : null,
    auth: message.auth ? JSON.stringify(message.auth) : null,
    snippet,
    headerJson,
    extra: extra ? JSON.stringify(extra) : null,
    due: dueHour(message),
    geo: message.geo ? JSON.stringify({ country: message.geo.country, categories: message.geo.categories }) : null,
  };
}

/** True when writing `next` would store exactly what is stored for `stored` (read back by readSnapshot). */
export function sameStoredMessage(next: MailMessage, stored: MailMessage): boolean {
  if (next.id !== stored.id) return false;
  const a = messagePlain(next);
  const b = messagePlain(stored);
  for (const key of Object.keys(a) as Array<keyof typeof a>) if (a[key] !== b[key]) return false;
  return true;
}

export async function insertMessage(
  db: MailQuery,
  tenantId: string,
  message: MailMessage,
  rawKey: string | null,
  serverRev = 0,
  wordMemo?: Map<string, string>,
): Promise<void> {
  assertTenantId(tenantId);
  assertId(message.id, "message id");
  assertId(message.threadId, "thread id");
  const plain = messagePlain(message);
  const { subject, snippet, fromEmail } = plain;
  await db.query(
    `insert into cumulus_mail.messages (
       tenant_id, id, thread_id, folder, from_name, from_email, to_json, cc_json, subject, body,
       sent_at, unread, starred, labels_json, snooze_until, delivery_json, raw_key, auth_json,
       snippet_enc, headers_enc, extras_enc, due_at, server_rev, geo_json
     ) values (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24
     )
     on conflict (tenant_id, id) do update set
       thread_id = excluded.thread_id,
       folder = excluded.folder,
       from_name = excluded.from_name,
       from_email = excluded.from_email,
       to_json = excluded.to_json,
       cc_json = excluded.cc_json,
       subject = excluded.subject,
       body = excluded.body,
       sent_at = excluded.sent_at,
       unread = excluded.unread,
       starred = excluded.starred,
       labels_json = excluded.labels_json,
       snooze_until = excluded.snooze_until,
       delivery_json = excluded.delivery_json,
       raw_key = coalesce(excluded.raw_key, cumulus_mail.messages.raw_key),
       auth_json = excluded.auth_json,
       snippet_enc = excluded.snippet_enc,
       headers_enc = excluded.headers_enc,
       extras_enc = excluded.extras_enc,
       geo_json = excluded.geo_json,
       due_at = excluded.due_at,
       server_rev = greatest(cumulus_mail.messages.server_rev, excluded.server_rev)`,
    [
      tenantId,
      message.id,
      plain.threadId,
      plain.folder,
      sealText(tenantId, plain.fromName),
      sealText(tenantId, fromEmail),
      sealText(tenantId, plain.to),
      sealText(tenantId, plain.cc),
      sealText(tenantId, subject),
      sealText(tenantId, plain.body),
      plain.at,
      plain.unread,
      plain.starred,
      plain.labels,
      plain.snoozeUntil,
      plain.delivery ? sealText(tenantId, plain.delivery) : null,
      rawKey,
      plain.auth ? sealText(tenantId, plain.auth) : null,
      sealText(tenantId, snippet),
      plain.headerJson ? sealText(tenantId, plain.headerJson) : null,
      plain.extra ? sealText(tenantId, plain.extra) : null,
      plain.due,
      Math.max(0, Math.trunc(serverRev)),
      plain.geo ? sealText(tenantId, plain.geo) : null,
    ],
  );
  await db.query(`delete from cumulus_mail.message_blind where tenant_id = $1 and message_id = $2`, [
    tenantId,
    message.id,
  ]);
  const indexed: Array<[string, string]> = [
    ["subject", subject],
    ["from", fromEmail],
    ["snippet", snippet],
  ];
  for (const person of [...message.to, ...message.cc]) indexed.push(["to", person.email]);
  // One statement for every index row (subject, sender, snippet, each recipient): a message with many
  // recipients was one round trip per row, which on Workers is one Hyperdrive trip each.
  const rows = indexed.filter(([, value]) => value.trim());
  if (rows.length) {
    await db.query(
      `insert into cumulus_mail.message_blind (tenant_id, message_id, field, bidx)
       select $1, $2, field, bidx from unnest($3::text[], $4::text[]) as row(field, bidx)
       on conflict do nothing`,
      [tenantId, message.id, rows.map(([field]) => field), rows.map(([field, value]) => blindIndex(tenantId, field, value))],
    );
  }
  // Encrypted word index for server-side search (search.ts): one upsert into message_words.
  await indexMessageWords(db, tenantId, message, wordMemo);
}

/** Every message of a mailbox, or only those with the given ids (decrypting just what is asked for). */
export async function readMessages(db: MailQuery, tenantId: string, ids?: readonly string[]): Promise<MailMessage[]> {
  assertTenantId(tenantId);
  if (ids && ids.length === 0) return [];
  const messages = await db.query<MessageRow>(
    `select id, thread_id, folder, from_name, from_email, to_json, cc_json, subject, body, sent_at,
            unread, starred, labels_json, snooze_until, delivery_json, raw_key, auth_json,
            snippet_enc, headers_enc, extras_enc, geo_json
     from cumulus_mail.messages where tenant_id = $1${ids ? " and id = any($2::text[])" : ""}`,
    ids ? [tenantId, [...ids]] : [tenantId],
  );
  return messages.map((row) => rowToMessage(row, [], tenantId));
}

export async function findMessageIds(
  db: MailQuery,
  tenantId: string,
  field: "subject" | "from" | "to" | "snippet",
  value: string,
): Promise<string[]> {
  assertTenantId(tenantId);
  const rows = await db.query<{ message_id: string }>(
    `select message_id from cumulus_mail.message_blind
     where tenant_id = $1 and field = $2 and bidx = $3`,
    [tenantId, field, blindIndex(tenantId, field, value)],
  );
  return rows.map((row) => row.message_id);
}

export async function writeDelivery(
  db: MailQuery,
  tenantId: string,
  messageId: string,
  hops: MailMessage["delivery"],
): Promise<void> {
  await db.query(
    `update cumulus_mail.messages set delivery_json = $3, server_rev = server_rev + 1 where tenant_id = $1 and id = $2`,
    [tenantId, messageId, hops ? sealText(tenantId, JSON.stringify(hops)) : null],
  );
}

export async function insertAttachment(
  db: MailQuery,
  tenantId: string,
  messageId: string,
  file: StoredAttachment,
): Promise<void> {
  assertId(file.id ?? "", "attachment id");
  await db.query(
    `insert into cumulus_mail.attachments (
       tenant_id, id, message_id, name, size, content_type, sha256, object_key
     ) values ($1,$2,$3,$4,$5,$6,$7,$8)
     on conflict (tenant_id, id) do update set
       message_id = excluded.message_id,
       name = excluded.name,
       size = excluded.size,
       content_type = excluded.content_type,
       sha256 = excluded.sha256,
       object_key = excluded.object_key`,
    [tenantId, file.id, messageId, file.name, file.size, file.contentType, file.sha256, file.objectKey],
  );
}

/** A text field from the client, cut to its column's size; anything that isn't a string is stored empty. */
function cut(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

const INSERT_BATCH = 1000;

/**
 * Inserts `items` with `sql` (`$1` = tenant id, `$2…` = one array per column, in `columns` order),
 * INSERT_BATCH rows per statement.
 */
async function insertBatched<T>(
  db: MailQuery,
  sql: string,
  tenantId: string,
  items: readonly T[],
  columns: (item: T) => unknown[],
): Promise<void> {
  for (let start = 0; start < items.length; start += INSERT_BATCH) {
    const rows = items.slice(start, start + INSERT_BATCH).map(columns);
    const width = rows[0]!.length;
    const arrays = Array.from({ length: width }, (_, column) => rows.map((row) => row[column]));
    await db.query(sql, [tenantId, ...arrays]);
  }
}

/** One row per id, the last copy winning (as for messages): a client that sent an id twice must not fail every save on the primary key. */
function lastById<T extends { id: string }>(items: readonly T[]): T[] {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

export async function replaceMailboxContents(
  db: MailQuery,
  tenantId: string,
  snapshot: MailboxSnapshot,
  files: Array<{ messageId: string; file: StoredAttachment }>,
  rawKeys: Map<string, string | null>,
  revs: Record<string, number> = {},
  guard?: SaveTag,
  previous?: MailMessage[],
): Promise<void> {
  assertTenantId(tenantId);
  // `previous`: the messages as stored when the save read them (writeSnapshot). A message the save writes
  // back exactly as stored keeps its row, and with it its search and lookup index rows: re-sealing and
  // re-indexing every message on every save was most of a save's CPU. Every other message is deleted and
  // written again, as before. Without `previous` (a backup import) the whole mailbox is replaced.
  const stored = new Map((previous ?? []).map((message) => [message.id, message]));
  const seen = new Map<string, number>();
  for (const message of snapshot.messages) seen.set(message.id, (seen.get(message.id) ?? 0) + 1);
  const untouched = new Set<string>();
  for (const message of snapshot.messages) {
    const was = stored.get(message.id);
    // An id sent twice is written as before (the last copy wins), never kept.
    if (was && seen.get(message.id) === 1 && sameStoredMessage(message, was)) untouched.add(message.id);
  }
  await withTransaction(db, async () => {
    await lockMailbox(db, tenantId);
    if (guard) await assertStillNewest(db, tenantId, guard);
    const previous = await readSettings(db, tenantId);
    const settings = await acceptMailboxKey(keepServerNotes(previous, keepVerified(previous, withOwnershipTxt(tenantId, sanitizeSettings(snapshot.settings, mailDomain())))));
    // A closed mailbox (account.deleted) publishes no key: its addresses no longer receive mail.
    await publishMailboxKey(db, tenantId, [snapshot.me?.email ?? "", ...snapshot.aliases], settings.closedAt ? null : (settings.mailboxKey?.publicKey ?? null));
    // With `previous`, only messages this save knew about (as read, or as sent) are replaced. Mail delivered after
    // the save read the mailbox (inbound, an inside copy: written without the mailbox lock) is in neither list and
    // is left alone, with its attachments; a full replace (no `previous`) still clears everything.
    const known = previous ? [...new Set([...stored.keys(), ...snapshot.messages.map((message) => message.id)])] : null;
    if (known) {
      await db.query(`delete from cumulus_mail.attachments where tenant_id = $1 and message_id = any($2::text[])`, [tenantId, known]);
    } else {
      await db.query(`delete from cumulus_mail.attachments where tenant_id = $1`, [tenantId]);
    }
    if (untouched.size) {
      // Only a row that is current is kept: every text field sealed, a snippet, and a search row. A full
      // rewrite used to repair older rows on the next save (plaintext from before field sealing, no snippet
      // or lookup rows from before 0004, no word row), and still does for those. A row another request
      // removed since this save read it is written again, as a full replace would.
      const current = await db.query<{ id: string }>(
        `select m.id from cumulus_mail.messages m
          where m.tenant_id = $1 and m.id = any($2::text[])
            and cumulus_mail.sealed(m.from_name) and cumulus_mail.sealed(m.from_email) and cumulus_mail.sealed(m.to_json)
            and cumulus_mail.sealed(m.cc_json) and cumulus_mail.sealed(m.subject) and cumulus_mail.sealed(m.body)
            and cumulus_mail.sealed(m.snippet_enc)
            and (m.delivery_json is null or cumulus_mail.sealed(m.delivery_json))
            and (m.auth_json is null or cumulus_mail.sealed(m.auth_json))
            and (m.headers_enc is null or cumulus_mail.sealed(m.headers_enc))
            and (m.extras_enc is null or cumulus_mail.sealed(m.extras_enc))
            and (m.geo_json is null or cumulus_mail.sealed(m.geo_json))
            and exists (select 1 from cumulus_mail.message_words w where w.tenant_id = m.tenant_id and w.message_id = m.id)`,
        [tenantId, [...untouched]],
      );
      const keep = new Set(current.map((row) => row.id));
      for (const id of [...untouched]) if (!keep.has(id)) untouched.delete(id);
    }
    if (known) {
      await db.query(
        `delete from cumulus_mail.messages where tenant_id = $1 and id = any($2::text[]) and not (id = any($3::text[]))`,
        [tenantId, known, [...untouched]],
      );
    } else {
      await db.query(`delete from cumulus_mail.messages where tenant_id = $1 and not (id = any($2::text[]))`, [tenantId, [...untouched]]);
    }
    await db.query(`delete from cumulus_mail.aliases where tenant_id = $1`, [tenantId]);
    await db.query(`delete from cumulus_mail.contacts where tenant_id = $1`, [tenantId]);
    await db.query(`delete from cumulus_mail.tasks where tenant_id = $1`, [tenantId]);
    await db.query(`delete from cumulus_mail.rules where tenant_id = $1`, [tenantId]);
    await db.query(`delete from cumulus_mail.briefs where tenant_id = $1`, [tenantId]);
    // The display name is the owner's to change (first-run setup, settings); the address never is. Decided again
    // here, under the lock, against the stored name: a Cumulus://ID rename that landed while this save ran stays.
    const sentName = (snapshot.me?.name ?? "").replace(/[\r\n\t"<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    const storedRow = await db.query<{ display_name: string | null }>(`select display_name from cumulus_mail.mailboxes where tenant_id = $1`, [tenantId]);
    const storedName = storedRow[0]?.display_name ? openText(tenantId, storedRow[0].display_name) : "";
    const displayName = keptDisplayName(sentName, storedName, previous.renames);
    await db.query(
      `update cumulus_mail.mailboxes
          set signature = $2, settings_enc = $3, display_name = coalesce($4, display_name), geo_routing = $5
        where tenant_id = $1`,
      [
        tenantId,
        sealText(tenantId, snapshot.signature.slice(0, 4000)),
        sealText(tenantId, JSON.stringify(settings)),
        displayName ? sealText(tenantId, displayName) : null,
        snapshot.geoRouting === true,
      ],
    );
    // One save's word values (search.ts), for this tenant only; dropped when the save ends.
    const wordMemo = new Map<string, string>();
    for (const message of snapshot.messages) {
      if (untouched.has(message.id)) continue;
      await insertMessage(db, tenantId, message, rawKeys.get(message.id) ?? null, revs[message.id] ?? 0, wordMemo);
    }
    for (const entry of files) {
      await insertAttachment(db, tenantId, entry.messageId, entry.file);
    }
    for (const alias of snapshot.aliases) {
      await db.query(
        `insert into cumulus_mail.aliases (tenant_id, address, address_bidx) values ($1, $2, $3)
         on conflict (tenant_id, address_bidx) do nothing`,
        [tenantId, sealText(tenantId, alias), addressBlind(tenantId, alias)],
      );
    }
    // One insert per INSERT_BATCH rows (unnest of column arrays), not one per row: a save writes every
    // contact, task and rule again, and 10,000 contacts were 10,000 round trips on each save.
    const contacts = lastById(snapshot.contacts);
    for (const contact of contacts) assertId(contact.id, "contact id");
    await insertBatched(
      db,
      `insert into cumulus_mail.contacts (tenant_id, id, name, email, org, note, private_enc)
       select $1::text, * from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])`,
      tenantId,
      contacts,
      (contact) => [contact.id, cut(contact.name, 200), cut(contact.email, 320), cut(contact.org, 200), cut(contact.note, 2000), sealPrivate(tenantId, contact)],
    );
    const tasks = lastById(snapshot.tasks);
    for (const task of tasks) assertId(task.id, "task id");
    await insertBatched(
      db,
      `insert into cumulus_mail.tasks (tenant_id, id, title, detail, done, message_id)
       select $1::text, * from unnest($2::text[], $3::text[], $4::text[], $5::boolean[], $6::text[])`,
      tenantId,
      tasks,
      (task) => [task.id, cut(task.title, 300), cut(task.detail, 2000), task.done === true, typeof task.messageId === "string" ? task.messageId : null],
    );
    const rules = lastById(snapshot.rules);
    for (const rule of rules) assertId(rule.id, "rule id");
    await insertBatched(
      db,
      `insert into cumulus_mail.rules (tenant_id, id, from_match, action, label)
       select $1::text, * from unnest($2::text[], $3::text[], $4::text[], $5::text[])`,
      tenantId,
      rules,
      (rule) => [rule.id, cut(rule.from, 320), rule.action, typeof rule.label === "string" ? rule.label.slice(0, 80) : null],
    );
    await publishRoutes(db, tenantId, { ...snapshot, settings });
    // IMAP UID bookkeeping for the read-only bridge. A no-op unless MAIL_BRIDGE=on.
    // A message written back exactly as stored keeps its modseq, so a client syncing after the save sees only what changed.
    await syncUidsForMailbox(db, tenantId, snapshot.messages.map((m) => ({ id: m.id, folder: asFolder(m.folder), unchanged: untouched.has(m.id) })));
    await insertBatched(
      db,
      `insert into cumulus_mail.briefs (tenant_id, brief_key, body) select $1::text, * from unnest($2::text[], $3::text[])`,
      tenantId,
      [...new Map(Object.entries(snapshot.briefs).map(([key, text]) => [key.slice(0, 2000), text.slice(0, 8000)]))],
      ([key, text]) => [key, text],
    );
  });
}

export async function readProfile(db: MailQuery, tenantId: string): Promise<MailProfile | null> {
  const rows = await db.query<{
    address: string;
    display_name: string;
    cid: string;
    plan: string;
    quota_gb: number;
    plan_id: string;
    plan_status: string;
  }>(
    `select address, display_name, cid, plan, quota_gb, plan_id, plan_status from cumulus_mail.mailboxes where tenant_id = $1`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    name: openText(tenantId, row.display_name),
    email: openText(tenantId, row.address),
    cid: row.cid,
    plan: planLabel(row.plan_id, row.plan_status),
    quotaGb: limitsFor(row.plan_id, row.plan_status).quotaGb,
    limits: limitsFor(row.plan_id, row.plan_status),
  };
}

export type { ArchitectTask, Contact, MailRule };

function parseSettings(tenantId: string, stored: string | null): MailSettings {
  if (!stored) return defaultSettings();
  try {
    const raw = JSON.parse(openText(tenantId, stored)) as { domains?: Array<{ domain?: unknown; txtValue?: unknown }> };
    const settings = withOwnershipTxt(tenantId, sanitizeSettings(raw, mailDomain()));
    // A domain verified under the old shared record (anyone's TXT verified it for everyone) is checked again once.
    const ownBound = new Set((raw.domains ?? []).filter((d) => typeof d?.domain === "string" && d.txtValue === ownershipTxt(tenantId, d.domain).value).map((d) => String(d.domain).toLowerCase()));
    return { ...settings, domains: settings.domains.map((d) => (ownBound.has(d.domain) ? d : { ...d, verified: false })) };
  } catch {
    return defaultSettings();
  }
}

/**
 * The coarse due column (migration 0009): for a draft, its schedule rounded down to the hour, or
 * 'infinity' when it has none; NULL for every other folder. Only the hour is stored in the clear.
 */
export function dueHour(message: Pick<MailMessage, "folder" | "extra">): string | null {
  if (message.folder !== "drafts") return null;
  const at = message.extra?.scheduleAt ? Date.parse(message.extra.scheduleAt) : Number.NaN;
  if (!Number.isFinite(at)) return "infinity";
  return new Date(Math.floor(at / 3_600_000) * 3_600_000).toISOString();
}

function sealPrivate(tenantId: string, contact: Contact): string | null {
  const phone = cut(contact.phone, 1_000).trim().slice(0, 40);
  const address = cut(contact.address, 10_000).trim().slice(0, 300);
  const publicKey = cut(contact.publicKey, 100_000).trim().slice(0, 20_000);
  const groups = cleanGroups(contact.groups);
  if (!phone && !address && !publicKey && groups.length === 0) return null;
  return sealText(tenantId, JSON.stringify({ phone, address, publicKey, groups }));
}

function openPrivate(tenantId: string, stored: string | null): Pick<Contact, "phone" | "address" | "publicKey" | "groups"> {
  if (!stored) return {};
  try {
    const parsed = JSON.parse(openText(tenantId, stored)) as { phone?: string; address?: string; publicKey?: string; groups?: unknown };
    const groups = cleanGroups(parsed.groups);
    return {
      phone: parsed.phone || undefined,
      address: parsed.address || undefined,
      publicKey: parsed.publicKey || undefined,
      ...(groups.length ? { groups } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * The addresses mail is delivered to this mailbox for. An alias on a custom domain is routed only while this mailbox
 * has that domain verified: it stays saved (and routes again once the domain verifies; mail arriving while the
 * check finds the record missing, a DNS failure included, isn't routed), but a domain removed or no longer pointing
 * here doesn't keep receiving mail, or block the domain's next owner from that address.
 */
export type RouteState = Pick<MailboxSnapshot, "aliases" | "settings"> & { me: Pick<MailboxSnapshot["me"], "email" | "limits"> };

export function routedAddresses(snapshot: RouteState): string[] {
  const verified = new Set((snapshot.settings?.domains ?? []).filter((d) => d.verified).map((d) => d.domain.toLowerCase()));
  const platform = mailDomain().toLowerCase();
  const routable = (alias: string) => {
    const domain = alias.slice(alias.lastIndexOf("@") + 1).toLowerCase();
    return domain === platform || verified.has(domain);
  };
  const addresses = [snapshot.me.email, ...snapshot.aliases.filter(routable)];
  const catchAllAllowed = snapshot.me.limits?.catchAll ?? true;
  for (const domain of snapshot.settings?.domains ?? []) {
    if (catchAllAllowed && domain.verified && domain.catchAll) addresses.push(catchAllAddress(domain.domain));
  }
  return addresses;
}

/** Just what routing needs (no messages), for the domain check. */
export async function readRouteState(db: MailQuery, tenantId: string): Promise<RouteState | null> {
  const rows = await db.query<{ address: string; plan_id: string; plan_status: string }>(
    `select address, plan_id, plan_status from cumulus_mail.mailboxes where tenant_id = $1`,
    [tenantId],
  );
  const box = rows[0];
  if (!box) return null;
  const aliases = await db.query<{ address: string }>(`select address from cumulus_mail.aliases where tenant_id = $1`, [tenantId]);
  return {
    me: { email: openText(tenantId, box.address), limits: limitsFor(box.plan_id, box.plan_status) },
    aliases: aliases.map((row) => openText(tenantId, row.address)),
    settings: await readSettings(db, tenantId),
  };
}

/**
 * Publish this mailbox's routes, leaving out any address (or catch-all) another mailbox already routes: after a
 * domain changed hands, the new owner keeps its addresses even if the old mailbox verifies again. The mailbox's own
 * address is always published when it is on Mail's domain.
 */
export async function publishRoutes(db: MailQuery, tenantId: string, state: RouteState): Promise<void> {
  // The Cumulus://ID behind it was deleted: stored mail stays readable, but nothing is delivered to it again.
  if (state.settings?.closedAt) return replaceRoutedAddresses(db, tenantId, []);
  const own = state.me.email.toLowerCase();
  const keep: string[] = [];
  for (const address of routedAddresses(state)) {
    // The own address skips the check only on Mail's domain; one elsewhere yields to the mailbox routing it
    // (its alias or its catch-all there).
    const isOwn = address.toLowerCase() === own;
    const owner = isOwn
      ? ownsAddressOutright(own) ? null : await findTenantByAddress(db, address)
      : await findOwnerOfAddress(db, address);
    if (owner === null || owner === tenantId) keep.push(address);
  }
  await replaceRoutedAddresses(db, tenantId, keep);
}

export async function readSettings(db: MailQuery, tenantId: string): Promise<MailSettings> {
  assertTenantId(tenantId);
  const rows = await db.query<{ settings_enc: string | null }>(
    `select settings_enc from cumulus_mail.mailboxes where tenant_id = $1`,
    [tenantId],
  );
  return parseSettings(tenantId, rows[0]?.settings_enc ?? null);
}

/** Holds the mailbox row until the transaction ends, so settings read-modify-writes never lose each other's changes. */
export async function lockMailbox(db: MailQuery, tenantId: string): Promise<void> {
  await db.query(`select 1 from cumulus_mail.mailboxes where tenant_id = $1 for update`, [tenantId]);
}

/**
 * Read, change and write a mailbox's settings under the row lock. Use it for every server-side change, so one
 * that runs at the same time as another (a save, a deletion closing the mailbox) can't put back what it removed.
 */
export async function updateSettings(db: MailQuery, tenantId: string, change: (settings: MailSettings) => MailSettings | Promise<MailSettings>): Promise<MailSettings> {
  return withTransaction(db, async () => {
    await lockMailbox(db, tenantId);
    const next = await change(await readSettings(db, tenantId));
    await writeSettings(db, tenantId, next);
    return next;
  });
}

export async function writeSettings(db: MailQuery, tenantId: string, settings: MailSettings): Promise<void> {
  assertTenantId(tenantId);
  const clean = await acceptMailboxKey(withOwnershipTxt(tenantId, sanitizeSettings(settings, mailDomain())));
  await db.query(`update cumulus_mail.mailboxes set settings_enc = $2 where tenant_id = $1`, [
    tenantId,
    sealText(tenantId, JSON.stringify(clean)),
  ]);
  const profile = await readProfile(db, tenantId);
  if (profile) {
    await publishMailboxKey(db, tenantId, await mailboxAddresses(db, tenantId, profile.email), clean.closedAt ? null : (clean.mailboxKey?.publicKey ?? null));
  }
}
