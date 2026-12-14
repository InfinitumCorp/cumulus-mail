/**
 * The message read behind `FETCH` (docs/imap-bridge.md S4, text form): the bridge learns UIDs from the sync
 * read, then asks for those messages here. They come back in the shape the IMAP core renders (`BridgeMail`).
 *
 * Read-only, like sync.ts: this module writes nothing. A UID is answered only while its message is still in
 * the folder asked for, so a moved or expunged UID never returns mail from somewhere else.
 */
import { assertTenantId } from "../../storage/adapter.ts";
import type { Person } from "../model.ts";
import { HYBRID_PREFIX } from "../pqc.ts";
import type { MailQuery } from "../query.ts";
import { readMessages } from "../records.ts";
import type { BridgeMail } from "./imap-core.ts";
import { existingFolderState } from "./uids.ts";

/** Most UIDs one call may ask for. */
export const MAX_READ_UIDS = 50;
/** Body octets one answer aims to stay under. One larger message is still returned, on its own. */
export const MAX_READ_BYTES = 4 * 1024 * 1024;

/** Shown in place of text sealed to the mailbox key, which neither the server nor the bridge can open. */
export const SEALED_SUBJECT = "(encrypted subject)";
export const SEALED_BODY = "This message is end-to-end encrypted. Open it in Cumulus://Mail to read it.";

export type ReadResponse = {
  folder: string;
  /** 0 when the folder has no numbering yet. */
  uidvalidity: number;
  /** In UID order. A UID that is not (or no longer) in the folder is simply absent. */
  messages: BridgeMail[];
  /** UIDs left out to keep the answer small: ask for them again. */
  deferred: number[];
};

/** "Name" <address>, on one line. Characters that would end the quoted name or the address early are dropped. */
function address(person: Person): string {
  const email = person.email.replace(/[\r\n<>",]/g, "");
  const name = person.name.replace(/[\r\n"\\]+/g, " ").trim();
  return name && name !== email ? `"${name}" <${email}>` : email;
}

export async function readFolderMessages(
  db: MailQuery,
  tenantId: string,
  request: { folder: string; uids: number[] },
  options: { maxBytes?: number } = {},
): Promise<ReadResponse> {
  assertTenantId(tenantId);
  const { folder } = request;
  const state = await existingFolderState(db, tenantId, folder);
  const uids = [...new Set(request.uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))].slice(0, MAX_READ_UIDS);
  if (!state || uids.length === 0) return { folder, uidvalidity: state?.uidvalidity ?? 0, messages: [], deferred: [] };

  const rows = await db.query<{ uid: number | string; message_id: string }>(
    `select u.uid, u.message_id
       from cumulus_mail.message_uids u
       join cumulus_mail.messages m on m.tenant_id = u.tenant_id and m.id = u.message_id and m.folder = u.folder
      where u.tenant_id = $1 and u.folder = $2 and u.expunged = false and u.uid = any($3::bigint[])
      order by u.uid`,
    [tenantId, folder, uids],
  );
  const stored = await readMessages(db, tenantId, rows.map((row) => row.message_id));
  const byId = new Map(stored.map((message) => [message.id, message]));

  const budget = options.maxBytes ?? MAX_READ_BYTES;
  const encoder = new TextEncoder();
  const messages: BridgeMail[] = [];
  const deferred: number[] = [];
  let used = 0;
  for (const row of rows) {
    const message = byId.get(row.message_id);
    if (!message) continue;
    // PGP armor is left as it is: a mail client holding the key can open it. The hybrid format it cannot.
    const body = message.body.startsWith(HYBRID_PREFIX) ? SEALED_BODY : message.body;
    const bytes = encoder.encode(body).byteLength;
    if (deferred.length > 0 || (messages.length > 0 && used + bytes > budget)) {
      deferred.push(Number(row.uid));
      continue;
    }
    used += bytes;
    messages.push({
      uid: Number(row.uid),
      subject: message.subject.startsWith(HYBRID_PREFIX) ? SEALED_SUBJECT : message.subject,
      from: address(message.from),
      to: message.to.map(address).join(", "),
      ...(message.cc.length > 0 ? { cc: message.cc.map(address).join(", ") } : {}),
      body,
      seen: !message.unread,
      bytes,
      at: message.at,
    });
  }
  return { folder, uidvalidity: state.uidvalidity, messages, deferred };
}
