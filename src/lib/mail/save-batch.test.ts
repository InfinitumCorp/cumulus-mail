import assert from "node:assert/strict";
import { test } from "node:test";
import { openMailbox, writeSnapshot } from "./mailbox.ts";
import { readSnapshot } from "./records.ts";
import { createHarness, profile } from "./test-support.ts";

test("a save writes contacts, tasks, rules and briefs in batches: 10,000 contacts in a handful of statements, every field back as saved", async () => {
  const harness = await createHarness();
  try {
    const { db, storageFor } = harness;
    const me = profile("sb-ada", "sb.ada@cumuluscloud.app", "Ada");
    await openMailbox(db, "sb-ada", me);
    const contacts = Array.from({ length: 10_000 }, (_, i) => ({
      id: `c-${i}`, name: `Name ${i}`, email: `p${i}@example.org`, org: i % 2 ? "Org" : "", note: "",
      ...(i === 7 ? { phone: "555-0107", groups: ["Team"] } : {}),
    }));
    const tasks = [
      { id: "t-1", title: "Done one", detail: "d", done: true, messageId: "m-1" },
      { id: "t-2", title: "Open one", detail: "", done: false },
    ];
    const rules = [
      { id: "r-1", from: "news@example.org", action: "label" as const, label: "News" },
      { id: "r-2", from: "boss@example.org", action: "star" as const },
    ];
    let inserts = 0;
    const counting = {
      query: (text: string, params?: unknown[]) => {
        if (/insert into cumulus_mail\.(contacts|tasks|rules|briefs)/.test(text)) inserts += 1;
        return db.query(text, params);
      },
      transaction: undefined,
    };
    await writeSnapshot(counting as never, storageFor, "sb-ada", {
      me, messages: [], aliases: [], signature: "", contacts, tasks, rules, briefs: { "thread-1": "Short brief", "thread-2": "Other" },
    });
    assert.ok(inserts <= 13, `${inserts} insert statements`);
    const saved = await readSnapshot(db, "sb-ada");
    assert.equal(saved.contacts.length, 10_000);
    const seven = saved.contacts.find((c) => c.id === "c-7");
    assert.equal(seven?.email, "p7@example.org");
    assert.equal(seven?.phone, "555-0107");
    assert.deepEqual(seven?.groups, ["Team"]);
    assert.equal(saved.contacts.find((c) => c.id === "c-8")?.phone, undefined);
    const byId = Object.fromEntries(saved.tasks.map((t) => [t.id, t]));
    assert.equal(byId["t-1"]?.done, true);
    assert.equal(byId["t-1"]?.messageId, "m-1");
    assert.equal(byId["t-2"]?.done, false);
    assert.equal(byId["t-2"]?.messageId, undefined);
    const ruleById = Object.fromEntries(saved.rules.map((r) => [r.id, r]));
    assert.equal(ruleById["r-1"]?.label, "News");
    assert.equal(ruleById["r-2"]?.label, undefined);
    assert.deepEqual(saved.briefs, { "thread-1": "Short brief", "thread-2": "Other" });
    // A second save replaces, never duplicates; an empty list clears.
    await writeSnapshot(db, storageFor, "sb-ada", { ...saved, contacts: contacts.slice(0, 3), tasks: [], rules: [], briefs: {} });
    const again = await readSnapshot(db, "sb-ada");
    assert.equal(again.contacts.length, 3);
    assert.equal(again.tasks.length, 0);
    assert.equal(again.rules.length, 0);
    assert.deepEqual(again.briefs, {});
  } finally {
    await harness.close();
  }
});

test("readMessages with ids reads only those messages (the cron paths no longer decrypt a whole mailbox)", async () => {
  const harness = await createHarness();
  try {
    const { db, storageFor } = harness;
    const { readMessages } = await import("./records.ts");
    const me = profile("sb-ids", "sb.ids@cumuluscloud.app", "Ids");
    await openMailbox(db, "sb-ids", me);
    const message = (id: string) => ({
      id, threadId: id, folder: "inbox" as const, from: { name: "A", email: "a@example.org" }, to: [], cc: [],
      subject: `S ${id}`, body: "b", at: "2026-12-01T00:00:00.000Z", unread: true, starred: false, labels: [],
    });
    await writeSnapshot(db, storageFor, "sb-ids", { me, messages: ["m-a", "m-b", "m-c"].map(message), aliases: [], signature: "", contacts: [], tasks: [], rules: [], briefs: {} });
    assert.deepEqual((await readMessages(db, "sb-ids", ["m-b", "m-missing"])).map((m) => m.subject), ["S m-b"]);
    assert.deepEqual(await readMessages(db, "sb-ids", []), []);
    assert.equal((await readMessages(db, "sb-ids")).length, 3);
  } finally {
    await harness.close();
  }
});

test("ensureMailbox provisions without reading any message; openMailbox still returns the snapshot", async () => {
  const harness = await createHarness();
  try {
    const { db } = harness;
    const { ensureMailbox } = await import("./mailbox.ts");
    const me = profile("sb-ens", "sb.ens@cumuluscloud.app", "Ens");
    let messageReads = 0;
    const counting = { query: (text: string, params?: unknown[]) => { if (/from cumulus_mail\.messages/.test(text)) messageReads += 1; return db.query(text, params); } };
    await ensureMailbox(counting as never, "sb-ens", me);
    await ensureMailbox(counting as never, "sb-ens", me);
    assert.equal(messageReads, 0);
    const opened = await openMailbox(db, "sb-ens", me);
    assert.equal(opened.me.email, "sb.ens@cumuluscloud.app");
  } finally {
    await harness.close();
  }
});
