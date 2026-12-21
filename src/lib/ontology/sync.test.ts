import test from "node:test";
import assert from "node:assert/strict";
import { globalOntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { LineageGraph } from "./lineage.ts";
import { syncMailSnapshot, type MailSnapshot } from "./sync.ts";

const now = () => new Date("2026-12-21T12:00:00Z");
const snap = (): MailSnapshot => ({
  mailboxes: [{ id: "mb1", email: "a@example.test", name: "Alice" }],
  labels: [{ id: "l1", mailboxId: "mb1", name: "Work" }, { id: "lx", mailboxId: "nope", name: "Ghost" }],
  messages: [
    {
      id: "m1", threadId: "t1", mailboxId: "mb1", subject: "Hi", unread: true, direction: "inbound", folder: "inbox",
      from: { email: "Carol@Example.test", name: "Carol" }, to: [{ email: "a@example.test" }], labelIds: ["l1"],
      attachments: [{ id: "a1", filename: "f.pdf", size: 10 }],
    },
    { id: "m2", threadId: "t1", mailboxId: "mb1", unread: false, from: { email: "carol@example.test" } },
    { id: "bad", threadId: "t2", mailboxId: "mb1" } as never,
  ],
});

test("sync upserts objects, derived contacts/domains/threads and links", () => {
  const store = new OntologyStore(globalOntologyRegistry, { now });
  const lineage = new LineageGraph({ now });
  const r = syncMailSnapshot(store, snap(), lineage);
  assert.equal(store.listObjects("Message").length, 2);
  assert.equal(store.getObject("Thread", "t1")?.messageCount, 2);
  assert.ok(store.getObject("Contact", "carol@example.test"));
  assert.ok(store.getObject("Domain", "example.test"));
  assert.equal(store.listLinks("Message-in-Thread").length, 2);
  assert.equal(store.listLinks("Message-from-Contact").length, 2);
  assert.equal(store.listLinks("Message-has-Label").length, 1);
  assert.equal(store.listLinks("Message-has-Attachment").length, 1);
  assert.equal(store.listLinks("Mailbox-has-Label").length, 1);
  assert.ok(r.skipped.some((s) => s.type === "Label" && s.id === "lx"));
  assert.ok(r.skipped.some((s) => s.type === "Message" && s.id === "bad"));
  assert.equal(store.getObject("Message", "bad"), undefined);
});

test("sync is idempotent and lineage reaches downstream impact", () => {
  const store = new OntologyStore(globalOntologyRegistry, { now });
  const lineage = new LineageGraph({ now });
  syncMailSnapshot(store, snap(), lineage);
  const links = store.listLinks().length;
  const edges = lineage.listEdges().length;
  const r2 = syncMailSnapshot(store, snap(), lineage);
  assert.equal(r2.linksAdded, 0);
  assert.equal(store.listLinks().length, links);
  assert.equal(lineage.listEdges().length, edges);
  const impact = lineage.impactAnalysis({ type: "source-table", id: "mail" });
  assert.ok(impact.some((i) => i.node.type === "Message"));
});
