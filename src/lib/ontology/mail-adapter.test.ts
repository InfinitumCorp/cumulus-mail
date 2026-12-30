import test from "node:test";
import assert from "node:assert/strict";
import type { MailboxSnapshot } from "../mail/snapshot.ts";
import { mailboxToSyncSnapshot } from "./mail-adapter.ts";
import { globalOntologyRegistry } from "./registry.ts";
import { OntologyStore } from "./store.ts";
import { syncMailSnapshot } from "./sync.ts";

const box = {
  me: { name: "Alex", email: "alex@example.test", cid: "cid:a", plan: "Free", quotaGb: 15 },
  messages: [
    {
      id: "m1", threadId: "t1", folder: "inbox", from: { name: "Bo", email: "bo@x.test" },
      to: [{ name: "Alex", email: "alex@example.test" }], cc: [{ name: "", email: "cc@y.test" }],
      subject: "Hello", body: "SECRET BODY", at: "2026-12-21T10:00:00Z", unread: true, starred: false,
      labels: ["Work"], attachments: [{ name: "a.pdf", size: 5, dataBase64: "AAAA" }],
    },
    {
      id: "m2", threadId: "t1", folder: "sent", from: { name: "Alex", email: "alex@example.test" },
      to: [{ name: "Bo", email: "bo@x.test" }], cc: [], subject: "Re: Hello", body: "x",
      at: "2026-12-21T11:00:00Z", unread: false, starred: false, labels: [],
    },
  ],
} as unknown as MailboxSnapshot;

test("adapter maps a mailbox without leaking bodies and syncs cleanly", () => {
  const snap = mailboxToSyncSnapshot("u1", box);
  assert.ok(!JSON.stringify(snap).includes("SECRET BODY"));
  assert.ok(!JSON.stringify(snap).includes("AAAA"));
  assert.equal(snap.messages[1]!.direction, "outbound");
  assert.equal(snap.messages[1]!.sentAt, "2026-12-21T11:00:00Z");
  assert.deepEqual(snap.labels, [{ id: "u1:Work", mailboxId: "u1", name: "Work" }]);
  const store = new OntologyStore(globalOntologyRegistry, { now: () => new Date("2026-12-21T12:00:00Z") });
  const r = syncMailSnapshot(store, snap);
  assert.deepEqual(r.skipped, []);
  assert.equal(store.listObjects("Message").length, 2);
  assert.equal(store.listLinks("Message-has-Label").length, 1);
  assert.equal(store.listLinks("Message-to-Contact").length, 3);
  assert.equal(store.getObject("Thread", "t1")?.messageCount, 2);
});

test("adapter: empty mailbox syncs cleanly and a repeat sync creates no duplicates", () => {
  const empty = { ...box, messages: [] } as unknown as MailboxSnapshot;
  const store = new OntologyStore(globalOntologyRegistry, { now: () => new Date("2026-12-21T12:00:00Z") });
  const r0 = syncMailSnapshot(store, mailboxToSyncSnapshot("u1", empty));
  assert.deepEqual(r0.skipped, []);
  assert.equal(store.listObjects("Message").length, 0);
  const snap = mailboxToSyncSnapshot("u1", box);
  syncMailSnapshot(store, snap);
  const before = [store.listObjects("Message").length, store.listLinks("Message-to-Contact").length];
  syncMailSnapshot(store, snap);
  assert.deepEqual([store.listObjects("Message").length, store.listLinks("Message-to-Contact").length], before);
});

test("adapter: trims/drops blank labels, treats drafts as outbound, drops nameless attachments, derives attachment ids", () => {
  const b = {
    me: { name: "", email: "alex@example.test" },
    messages: [
      {
        id: "d1", threadId: "t9", folder: "drafts", from: { name: "", email: "alex@example.test" },
        to: [{ name: "", email: "" }, { name: "", email: "z@y.test" }], cc: [], subject: "",
        at: "2026-12-22T09:00:00Z", unread: false,
        labels: ["  Work  ", "   ", ""],
        attachments: [{ name: "", size: 1 }, { name: "f.txt", size: 2 }],
      },
    ],
  } as unknown as MailboxSnapshot;
  const snap = mailboxToSyncSnapshot("u2", b);
  const m = snap.messages[0]!;
  assert.equal(m.direction, "outbound");
  assert.equal(m.sentAt, "2026-12-22T09:00:00Z");
  assert.equal(m.receivedAt, undefined);
  assert.equal(m.subject, undefined);
  assert.deepEqual(m.labelIds, ["u2:Work"]);
  assert.deepEqual(snap.labels, [{ id: "u2:Work", mailboxId: "u2", name: "Work" }]);
  assert.deepEqual(m.to!.map((p) => p.email), ["z@y.test"]);
  assert.deepEqual(m.attachments, [{ id: "d1#0", filename: "f.txt", size: 2 }]);
  assert.equal(snap.mailboxes[0]!.name, undefined);
});
