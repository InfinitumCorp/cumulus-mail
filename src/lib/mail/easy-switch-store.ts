import { mergeImported } from "./easy-switch.ts";
import { openMailbox, writeSnapshot } from "./mailbox.ts";
import type { MailMessage } from "./model.ts";
import { DEFAULT_PLAN, limitsFor } from "./plans.ts";
import type { MailQuery } from "./query.ts";
import type { MailProfile } from "./snapshot.ts";
import type { TenantStorage } from "./delivery.ts";

/**
 * Adds messages read from Gmail or Outlook to this mailbox, through the normal save (so its limits and
 * checks apply). A message already here is skipped, and no more are added than the plan's message count
 * leaves room for. Mail that arrives, or changes on the server, while this runs is kept (knownIds and
 * knownRevs are the mailbox as it was read here). Returns how many were added.
 */
export async function addImportedMail(
  db: MailQuery,
  storageFor: TenantStorage,
  tenantId: string,
  profile: MailProfile,
  imported: MailMessage[],
): Promise<number> {
  const current = await openMailbox(db, tenantId, profile);
  const limit = (current.me.limits ?? limitsFor(DEFAULT_PLAN)).messages;
  const { messages, added } = mergeImported(current.messages, imported, limit);
  if (added === 0) return 0;
  await writeSnapshot(db, storageFor, tenantId, {
    ...current,
    messages,
    knownIds: current.messages.map((message) => message.id),
    knownRevs: current.revs ?? {},
    saveTab: undefined,
    saveSeq: undefined,
  });
  return added;
}
