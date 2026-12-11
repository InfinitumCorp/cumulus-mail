import assert from "node:assert/strict";
import { test } from "node:test";
import { applyRules, archiveThreads, emptyTrash, inBox, isSnoozed, listThreads, markThreadUnread, parsePeople, peopleToField, planDelivery, tomorrowMorning, trashThreads, withSignature } from "./logic.ts";
import { ME, SEED_MESSAGES, type MailMessage } from "./model.ts";

test("Cumulus recipients stay inside and everyone else is outbound", () => {
  const hops = planDelivery([
    { name: "Leah", email: "leah@cumuluscloud.app" },
    { name: "Priya", email: "priya.shah@vyral.example" },
    { name: "Leah again", email: "Leah@cumuluscloud.app" },
  ]);
  assert.equal(hops.length, 2);
  assert.equal(hops[0]?.status, "inside");
  assert.equal(hops[1]?.status, "outbound");
});

test("from: finds a sender and has:file finds an attachment", () => {
  const withFile: MailMessage = {
    ...SEED_MESSAGES[0]!,
    id: "file-1",
    threadId: "file-1",
    attachments: [{ name: "forecast.pdf", size: 1200 }],
  };
  const messages = [withFile, ...SEED_MESSAGES];
  assert.equal(listThreads(messages, "inbox", "from:leah", false).length > 0, true);
  assert.equal(listThreads(messages, "inbox", "from:nobody-zzz", false).length, 0);
  assert.equal(listThreads(messages, "inbox", "has:file", false)[0]?.id, "file-1");
  assert.equal(ME.email.endsWith("@cumuluscloud.app"), true);
});

test("a search term can match a different message in the same thread", () => {
  const first: MailMessage = {
    ...SEED_MESSAGES[0]!,
    id: "t-1",
    threadId: "th-split",
    from: { name: "Leah Okonkwo", email: "leah@cumuluscloud.app" },
    subject: "Hello",
    body: "See you Thursday.",
    attachments: undefined,
  };
  const reply: MailMessage = {
    ...SEED_MESSAGES[0]!,
    id: "t-2",
    threadId: "th-split",
    from: { name: "Alex Reid", email: ME.email },
    subject: "Re: Hello",
    body: "The budget appendix is attached in Drive.",
    at: "2026-11-05T13:00:00.000Z",
  };
  const rows = listThreads([first, reply, ...SEED_MESSAGES], "inbox", "from:leah budget", false);
  assert.equal(rows.some((row) => row.threadId === "th-split"), true);
});

test("a snoozed note leaves the inbox and an outside send sits in the outbox", () => {
  const message = { ...SEED_MESSAGES[0]!, snoozeUntil: "2099-01-01T00:00:00.000Z" };
  assert.equal(isSnoozed(message, Date.parse("2026-11-05T00:00:00.000Z")), true);
  assert.equal(inBox(message, "inbox", Date.parse("2026-11-05T00:00:00.000Z")), false);
  assert.equal(inBox(message, "snoozed", Date.parse("2026-11-05T00:00:00.000Z")), true);
  assert.equal(inBox(message, "inbox", Date.parse("2099-01-02T00:00:00.000Z")), true);
  const sent = {
    ...SEED_MESSAGES[0]!,
    id: "out-1",
    folder: "sent" as const,
    delivery: [{ email: "a@vyral.example", status: "outbound" as const, detail: "Accepted." }],
  };
  assert.equal(inBox(sent, "outbox"), true);
  assert.equal(tomorrowMorning(new Date("2026-11-05T22:00:00.000Z")), "2026-11-06T08:00:00.000Z");
});

test("archive, unread, and empty trash only touch the conversations you chose", () => {
  const archived = archiveThreads(SEED_MESSAGES, ["th-priya"]);
  assert.equal(archived.find((message) => message.threadId === "th-priya" && message.folder === "inbox"), undefined);
  assert.equal(archived.some((message) => message.threadId === "th-priya" && message.folder === "archive"), true);
  const unread = markThreadUnread(archived, "th-leah");
  assert.equal(unread.some((message) => message.threadId === "th-leah" && message.unread), true);
  const trashed = trashThreads(SEED_MESSAGES, ["th-leah"]);
  assert.equal(emptyTrash(trashed).some((message) => message.folder === "trash"), false);
});

test("rules archive a match and the signature stays above a quote", () => {
  const message = applyRules(SEED_MESSAGES.find((item) => item.from.email.includes("vyral"))!, [
    { id: "r1", from: "vyral", action: "archive" },
  ]);
  assert.equal(message.folder, "archive");
  const signed = withSignature("Hello\n\n—\nOn Monday, Leah wrote:\n> Hi", "Alex Reid");
  assert.equal(signed.startsWith("Hello\n\nAlex Reid\n\n—\n"), true);
});

test("a sealed subject is recognised, so the interface never saves its display copy back", async () => {
  const { isSealedMessage } = await import("./logic.ts");
  assert.equal(isSealedMessage({ subject: "cmh1.AAAA.BBBB" }), true);
  assert.equal(isSealedMessage({ subject: "-----BEGIN PGP MESSAGE-----\n...\n-----END PGP MESSAGE-----" }), true);
  assert.equal(isSealedMessage({ subject: "Encrypted message" }), false);
  assert.equal(isSealedMessage({ subject: "Lunch on Friday?" }), false);
});

test("a large mailbox lists, searches and filters unread in linear time", () => {
  const base = SEED_MESSAGES[0]!;
  const messages: MailMessage[] = [];
  for (let i = 0; i < 20000; i += 1) {
    messages.push({
      ...base,
      id: `bulk-${i}`,
      threadId: `bulk-thread-${i % 5000}`,
      subject: `Bulk ${i}`,
      body: i === 19999 ? "needle in the last message" : "plain body",
      unread: i % 7 === 0,
      at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
    });
  }
  const start = performance.now();
  const found = listThreads(messages, "inbox", "needle", false);
  const unread = listThreads(messages, "inbox", "", true);
  const elapsed = performance.now() - start;
  assert.deepEqual(found.map((row) => row.threadId), [`bulk-thread-${19999 % 5000}`]);
  const expectedUnread = new Set(messages.filter((m) => m.unread).map((m) => m.threadId));
  assert.equal(unread.length, expectedUnread.size);
  assert.ok(elapsed < 2000, `listThreads took ${elapsed} ms`);
});

test("a display name with a comma or semicolon stays one recipient through the compose field and back", () => {
  const people = [
    { name: "Doe, John", email: "j@x.com" },
    { name: 'Ann "A; B" \\ Lee', email: "a@x.com" },
    { name: "Cy", email: "cy@x.com" },
    { name: "d", email: "d@x.com" },
  ];
  const field = peopleToField(people);
  assert.equal(field, `"Doe, John" <j@x.com>, "Ann \\"A; B\\" \\\\ Lee" <a@x.com>, Cy <cy@x.com>, d <d@x.com>`);
  assert.deepEqual(parsePeople(field), people);
  // What people type: plain addresses split on commas and semicolons as before.
  assert.deepEqual(parsePeople("a@x.com; b@x.com, Bea <b2@x.com>").map((p) => p.email), ["a@x.com", "b@x.com", "b2@x.com"]);
  assert.deepEqual(parsePeople('"Doe, John" <j@x.com>'), [{ name: "Doe, John", email: "j@x.com" }]);
});
