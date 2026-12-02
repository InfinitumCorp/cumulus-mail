import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addImportedMail } from "./easy-switch-store.ts";
import {
  checkCallback,
  exchangeCode,
  importState,
  listProviderMessages,
  mergeImported,
  messagesFromGmail,
  messagesFromGraph,
  textFromHtml,
} from "./easy-switch.ts";
import { readSnapshot } from "./records.ts";
import { writeSnapshot } from "./mailbox.ts";
import type { MailMessage } from "./model.ts";
import { createHarness, profile } from "./test-support.ts";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");

function letter(id: string): MailMessage {
  return {
    id,
    threadId: id,
    folder: "inbox",
    from: { name: "A", email: "a@example.com" },
    to: [{ name: "Me", email: "me@cumuluscloud.app" }],
    cc: [],
    subject: id,
    body: "",
    at: "2026-11-01T00:00:00.000Z",
    unread: false,
    starred: false,
    labels: [],
  };
}

test("a multipart Gmail message gives its text/plain part, or its HTML part as text", () => {
  const [plain] = messagesFromGmail([
    {
      id: "g1",
      payload: {
        mimeType: "multipart/alternative",
        headers: [{ name: "Subject", value: "Hi" }, { name: "From", value: "Ada <ada@example.com>" }],
        parts: [
          { mimeType: "text/html", body: { data: b64("<p>html</p>") } },
          { mimeType: "text/plain", body: { data: b64("plain words") } },
        ],
      },
    },
  ]);
  assert.equal(plain!.body, "plain words");
  assert.equal(plain!.from.email, "ada@example.com");
  const [html] = messagesFromGmail([
    {
      id: "g2",
      payload: {
        mimeType: "multipart/mixed",
        parts: [{ mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: b64("<p>One &amp; two</p><script>x()</script>") } }] }],
      },
    },
  ]);
  assert.equal(html!.body, "One & two");
});

test("an Outlook message keeps its full body and first recipient, and HTML is read as text", () => {
  const [row] = messagesFromGraph([
    {
      id: "AAMk=1",
      subject: "Report",
      from: { emailAddress: { name: "Bea", address: "bea@example.com" } },
      toRecipients: [{ emailAddress: { name: "Me", address: "me@outlook.com" } }],
      body: { contentType: "html", content: "<div>Line one</div><div>Line two</div>" },
      bodyPreview: "Line one",
      receivedDateTime: "2026-11-30T10:00:00Z",
    },
  ]);
  assert.equal(row!.body, "Line one\nLine two");
  assert.equal(row!.to[0]!.email, "me@outlook.com");
  assert.equal(row!.labels[0], "Imported");
  assert.equal(textFromHtml("a<br>b &lt;c&gt;"), "a\nb <c>");
});

test("an import skips mail already here and stops at the plan's message count", () => {
  const existing = [letter("imp-1"), letter("m-own")];
  const merged = mergeImported(existing, [letter("imp-1"), letter("imp-2"), letter("imp-3"), letter("imp-2")], 4);
  assert.equal(merged.added, 2);
  assert.deepEqual(merged.messages.map((message) => message.id), ["imp-2", "imp-3", "imp-1", "m-own"]);
  assert.equal(mergeImported(existing, [letter("imp-9")], 2).added, 0, "a full mailbox takes none");
});

test("the code is traded at the provider's token endpoint with the registered redirect", async () => {
  const seen: Array<{ url: string; body: string }> = [];
  const token = await exchangeCode(
    "google",
    "the-code",
    "mail.cumuluscloud.app",
    { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec" },
    (async (url: string, init: RequestInit) => {
      seen.push({ url, body: String(init.body) });
      return Response.json({ access_token: "tok" });
    }) as typeof fetch,
  );
  assert.equal(token, "tok");
  assert.equal(seen[0]!.url, "https://oauth2.googleapis.com/token");
  assert.match(seen[0]!.body, /redirect_uri=https%3A%2F%2Fmail\.cumuluscloud\.app%2Fapi%2Fimport%2Fgoogle%2Fcallback/);
  await assert.rejects(
    exchangeCode("microsoft", "x", "h", {}, (async () => new Response("no", { status: 400 })) as unknown as typeof fetch),
    /refused/,
  );
});

test("Outlook messages are read with their bodies as text", async () => {
  let headers: Headers | undefined;
  const rows = await listProviderMessages("microsoft", "tok", (async (url: string, init: RequestInit) => {
    assert.match(url, /\$select=[^&]*body/);
    headers = new Headers(init.headers);
    return Response.json({ value: [{ id: "o1", subject: "S", body: { contentType: "text", content: "full text" } }] });
  }) as typeof fetch);
  assert.equal(headers?.get("authorization"), "Bearer tok");
  assert.match(headers?.get("prefer") ?? "", /text/);
  assert.equal(rows[0]!.body, "full text");
});

let harness: Awaited<ReturnType<typeof createHarness>>;
before(async () => {
  harness = await createHarness();
});
after(async () => {
  await harness.close();
});

test("imported mail is saved into the mailbox once, next to what was there", async () => {
  const { db, storageFor } = harness;
  const tenant = "import-ada";
  const me = profile(tenant, `${tenant}@cumuluscloud.app`, "Ada");
  const added = await addImportedMail(db, storageFor, tenant, me, messagesFromGraph([{ id: "o1", subject: "From Outlook", bodyPreview: "hello" }]));
  assert.equal(added, 1);
  const after1 = await readSnapshot(db, tenant);
  const imported = after1.messages.find((message) => message.id === "imp-o1");
  assert.equal(imported?.subject, "From Outlook");
  const before = after1.messages.length;
  assert.equal(await addImportedMail(db, storageFor, tenant, me, messagesFromGraph([{ id: "o1", subject: "From Outlook" }])), 0);
  assert.equal((await readSnapshot(db, tenant)).messages.length, before, "a second import of the same mail adds nothing");
  // An open tab that loaded before the import keeps it on its next save (the save names what it knew).
  const tab = { ...after1, messages: after1.messages.filter((message) => message.id !== "imp-o1"), knownIds: after1.messages.filter((m) => m.id !== "imp-o1").map((m) => m.id) };
  await writeSnapshot(db, storageFor, tenant, tab);
  assert.ok((await readSnapshot(db, tenant)).messages.some((message) => message.id === "imp-o1"));
});

test("a callback refuses a state for another provider, a forged or expired state, and an unconfigured import", () => {
  const key = "k".repeat(64);
  const on = { MAIL_BLOB_KEY: key, MAIL_PROVIDER_IMPORT: "on", GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec" };
  const now = Date.parse("2026-12-02T10:00:00Z");
  const state = importState("google", "import-ada", key, now);
  assert.deepEqual(checkCallback("google", { code: "c", state }, on, now), { ok: true, provider: "google", tenantId: "import-ada", code: "c" });
  assert.deepEqual(checkCallback("google", { code: "c", state }, { ...on, MAIL_PROVIDER_IMPORT: "" }, now), { ok: false, result: "failed" }, "off unless switched on");
  assert.deepEqual(checkCallback("microsoft", { code: "c", state }, on, now), { ok: false, result: "failed" }, "provider not configured");
  assert.deepEqual(checkCallback("microsoft", { code: "c", state }, { ...on, MICROSOFT_CLIENT_ID: "m", MICROSOFT_CLIENT_SECRET: "s" }, now), { ok: false, result: "failed" }, "a Google state on the Outlook callback");
  assert.deepEqual(checkCallback("google", { code: "c", state: `${state}x` }, on, now), { ok: false, result: "failed" }, "forged");
  assert.deepEqual(checkCallback("google", { code: "c", state: importState("google", "import-ada", "another key", now) }, on, now), { ok: false, result: "failed" });
  assert.deepEqual(checkCallback("google", { code: "c", state }, on, now + 11 * 60_000), { ok: false, result: "failed" }, "expired");
  assert.deepEqual(checkCallback("google", { error: "access_denied", state }, on, now), { ok: false, result: "cancelled" });
  assert.deepEqual(checkCallback("../x", { code: "c", state }, on, now), { ok: false, result: "failed" });
});
