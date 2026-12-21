/**
 * Mail -> ontology sync.
 *
 * Takes a neutral mail snapshot (mailboxes, labels, messages with sender/recipients/attachments)
 * and upserts the matching Objects and Links into an OntologyStore, recording object-level
 * lineage from the mail source table to each ontology object type. It is source-agnostic: the
 * caller reads the mail database and hands plain rows in, so nothing here sends or changes mail.
 *
 * - Idempotent: running the same snapshot twice changes nothing.
 * - Rows that fail Object Type validation are skipped and reported, never half-written.
 * - Contacts and Domains are derived from addresses (lower-cased); Thread messageCount is
 *   recomputed from the messages in the snapshot.
 * - Links are added only when both endpoints exist; existing links are left alone.
 */
import type { LineageGraph } from "./lineage.ts";
import { OntologyStore, type OntologyRecord } from "./store.ts";

export interface SyncAddress {
  email: string;
  name?: string;
}

export interface SyncMessage {
  id: string;
  threadId: string;
  mailboxId: string;
  subject?: string;
  snippet?: string;
  unread: boolean;
  receivedAt?: string;
  sentAt?: string;
  direction?: "inbound" | "outbound";
  deliveryStatus?: string;
  inReplyTo?: string;
  folder?: string;
  from?: SyncAddress;
  to?: SyncAddress[];
  labelIds?: string[];
  attachments?: { id: string; filename: string; size?: number }[];
}

export interface MailSnapshot {
  mailboxes: { id: string; email: string; name?: string; paused?: boolean }[];
  labels?: { id: string; mailboxId: string; name: string }[];
  messages: SyncMessage[];
  domains?: { domain: string; mxValid?: boolean }[];
}

export interface SyncReport {
  upserted: Record<string, number>;
  linksAdded: number;
  skipped: { type: string; id: string; reason: string }[];
}

export const SYNC_SOURCE = { type: "source-table", id: "mail" } as const;

const norm = (email: string) => email.trim().toLowerCase();
const domainOf = (email: string) => norm(email).split("@")[1] ?? "";

function clean(rec: OntologyRecord): OntologyRecord {
  return Object.fromEntries(Object.entries(rec).filter(([, v]) => v !== undefined));
}

export function syncMailSnapshot(store: OntologyStore, snapshot: MailSnapshot, lineage?: LineageGraph): SyncReport {
  const report: SyncReport = { upserted: {}, linksAdded: 0, skipped: [] };

  const put = (type: string, id: string, rec: OntologyRecord): boolean => {
    try {
      store.upsertObject(type, clean(rec));
      report.upserted[type] = (report.upserted[type] ?? 0) + 1;
      return true;
    } catch (err) {
      report.skipped.push({ type, id, reason: err instanceof Error ? err.message : String(err) });
      return false;
    }
  };
  const link = (type: string, from: string, to: string) => {
    const exists = store.listLinks(type).some((l) => l.sourceId === from && l.targetId === to);
    if (exists) return;
    try {
      store.addLink(type, from, to);
      report.linksAdded++;
    } catch (err) {
      report.skipped.push({ type, id: `${from}->${to}`, reason: err instanceof Error ? err.message : String(err) });
    }
  };

  const mailboxes = new Set<string>();
  for (const mb of snapshot.mailboxes) if (put("Mailbox", mb.id, { ...mb })) mailboxes.add(mb.id);

  const labels = new Set<string>();
  for (const l of snapshot.labels ?? []) {
    if (!mailboxes.has(l.mailboxId) && !store.getObject("Mailbox", l.mailboxId)) {
      report.skipped.push({ type: "Label", id: l.id, reason: `Unknown mailbox '${l.mailboxId}'.` });
      continue;
    }
    if (put("Label", l.id, { ...l })) {
      labels.add(l.id);
      link("Mailbox-has-Label", l.mailboxId, l.id);
    }
  }

  const domains = new Map<string, boolean | undefined>();
  for (const d of snapshot.domains ?? []) domains.set(d.domain.toLowerCase(), d.mxValid);

  const threadCounts = new Map<string, { subject?: string; count: number }>();
  for (const m of snapshot.messages) {
    const t = threadCounts.get(m.threadId) ?? { subject: undefined, count: 0 };
    t.count++;
    t.subject ??= m.subject;
    threadCounts.set(m.threadId, t);
  }
  for (const [id, t] of threadCounts) put("Thread", id, { id, subject: t.subject, messageCount: t.count });

  const contactName = new Map<string, string | undefined>();
  for (const m of snapshot.messages) {
    for (const a of [m.from, ...(m.to ?? [])]) {
      if (!a?.email) continue;
      const e = norm(a.email);
      if (!contactName.get(e)) contactName.set(e, a.name);
      const d = domainOf(e);
      if (d && !domains.has(d)) domains.set(d, undefined);
    }
  }
  for (const [email, name] of contactName) put("Contact", email, { email, name });
  for (const [domain, mxValid] of domains) put("Domain", domain, { domain, mxValid });

  for (const m of snapshot.messages) {
    const { from, to, labelIds, attachments, ...fields } = m;
    if (!put("Message", m.id, fields)) continue;
    link("Message-in-Thread", m.id, m.threadId);
    if (from?.email) link("Message-from-Contact", m.id, norm(from.email));
    for (const r of to ?? []) if (r.email) link("Message-to-Contact", m.id, norm(r.email));
    for (const lid of labelIds ?? []) if (labels.has(lid) || store.getObject("Label", lid)) link("Message-has-Label", m.id, lid);
    for (const a of attachments ?? []) {
      if (put("Attachment", a.id, { id: a.id, messageId: m.id, filename: a.filename, size: a.size })) {
        link("Message-has-Attachment", m.id, a.id);
      }
    }
  }

  if (lineage) {
    const known = new Set(lineage.listEdges().map((e) => e.id));
    for (const type of Object.keys(report.upserted)) {
      const id = `sync:${SYNC_SOURCE.id}->${type}`;
      if (known.has(id)) continue;
      lineage.addEdge({
        id,
        source: { ...SYNC_SOURCE },
        target: { type, id: "*" },
        edgeType: "source-of",
        metadata: { via: "syncMailSnapshot" },
      });
    }
  }
  return report;
}
