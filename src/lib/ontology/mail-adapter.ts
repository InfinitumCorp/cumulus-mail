/**
 * Adapter: the app's MailboxSnapshot (what the mail server loads for one signed-in mailbox)
 * -> the neutral MailSnapshot that syncMailSnapshot consumes. Pure and read-only.
 *
 * Privacy: message bodies, headers and attachment bytes are never copied. Only the subject,
 * folder, flags, addresses and attachment names/sizes reach the ontology. No snippet is built.
 * Labels are the message's label names, scoped per mailbox (`<mailboxId>:<name>`).
 */
import type { MailboxSnapshot } from "../mail/snapshot.ts";
import type { MailSnapshot, SyncMessage } from "./sync.ts";

const OUTBOUND_FOLDERS = new Set(["sent", "outbox", "drafts"]);

export function mailboxToSyncSnapshot(mailboxId: string, box: MailboxSnapshot): MailSnapshot {
  const labelNames = new Set<string>();
  const messages: SyncMessage[] = [];
  for (const m of box.messages) {
    const names = (m.labels ?? []).map((l) => l.trim()).filter(Boolean);
    for (const n of names) labelNames.add(n);
    const outbound = OUTBOUND_FOLDERS.has(m.folder);
    messages.push({
      id: m.id,
      threadId: m.threadId,
      mailboxId,
      subject: m.subject || undefined,
      unread: Boolean(m.unread),
      receivedAt: outbound ? undefined : m.at,
      sentAt: outbound ? m.at : undefined,
      direction: outbound ? "outbound" : "inbound",
      folder: m.folder,
      from: m.from?.email ? { email: m.from.email, name: m.from.name || undefined } : undefined,
      to: [...(m.to ?? []), ...(m.cc ?? [])]
        .filter((p) => p?.email)
        .map((p) => ({ email: p.email, name: p.name || undefined })),
      labelIds: names.map((n) => `${mailboxId}:${n}`),
      attachments: (m.attachments ?? [])
        .filter((a) => a.name)
        .map((a, i) => ({ id: a.id ?? `${m.id}#${i}`, filename: a.name, size: a.size })),
    });
  }
  return {
    mailboxes: [{ id: mailboxId, email: box.me.email, name: box.me.name || undefined }],
    labels: [...labelNames].map((name) => ({ id: `${mailboxId}:${name}`, mailboxId, name })),
    messages,
  };
}
