import assert from "node:assert/strict";
import { test } from "node:test";
import { ImportRefusedError, importFromProvider, importState, messagesFromGmail } from "./easy-switch.ts";

const SECRET = "test-secret-for-easy-switch";
const ENV = { MAIL_PROVIDER_IMPORT: "on", GOOGLE_CLIENT_ID: "gid", GOOGLE_CLIENT_SECRET: "gsecret", MICROSOFT_CLIENT_ID: "mid", MICROSOFT_CLIENT_SECRET: "msecret" };
const NOW = 1_800_000_000_000;

function fakeProvider() {
  const calls: Array<{ url: string; body?: string; auth?: string }> = [];
  const fetcher = (async (input: string, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? String(init.body) : undefined, auth: new Headers(init?.headers).get("authorization") ?? undefined });
    if (url.includes("/token")) return Response.json({ access_token: "provider-token" });
    if (url.endsWith("?maxResults=20")) return Response.json({ messages: [{ id: "m1" }, { id: "m2" }] });
    if (url.includes("gmail.googleapis.com")) {
      const id = url.split("/").pop()!.split("?")[0]!;
      return Response.json({
        id,
        payload: {
          headers: [
            { name: "From", value: `Ann <ann@example.com>` },
            { name: "Subject", value: `Hello ${id}` },
            { name: "Date", value: "Tue, 01 Dec 2026 10:00:00 +0000" },
          ],
          body: { data: Buffer.from(`Body ${id}`).toString("base64url") },
        },
      });
    }
    if (url.includes("graph.microsoft.com")) {
      return Response.json({ value: [{ id: "o1", subject: "From Outlook", bodyPreview: "hi", from: { emailAddress: { name: "Bo", address: "bo@example.com" } }, receivedDateTime: "2026-12-01T10:00:00Z" }] });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

const base = (over: Partial<Parameters<typeof importFromProvider>[0]> = {}) => ({
  provider: "google",
  code: "auth-code",
  state: importState("google", "tenant-a", SECRET, NOW),
  sessionTenantId: "tenant-a",
  secret: SECRET,
  appHost: "mail.example",
  env: ENV,
  now: NOW + 1_000,
  ...over,
});

test("a state issued to the signed-in mailbox imports the newest Gmail messages into the inbox", async () => {
  const { calls, fetcher } = fakeProvider();
  const out = await importFromProvider({ ...base(), fetcher });
  assert.equal(out.provider, "google");
  assert.deepEqual(out.messages.map((m) => [m.id, m.folder, m.subject, m.body, m.from.email, m.labels[0]]), [
    ["imp-m1", "inbox", "Hello m1", "Body m1", "ann@example.com", "Imported"],
    ["imp-m2", "inbox", "Hello m2", "Body m2", "ann@example.com", "Imported"],
  ]);
  // The code goes to the provider with the same redirect URI the start used; the token is used for the read.
  const token = calls.find((c) => c.url.includes("/token"))!;
  assert.match(token.body!, /redirect_uri=https%3A%2F%2Fmail.example%2Fapi%2Fimport%2Fgoogle%2Fcallback/);
  assert.ok(calls.filter((c) => c.url.includes("gmail")).every((c) => c.auth === "Bearer provider-token"));
});

test("Outlook works the same way", async () => {
  const { fetcher } = fakeProvider();
  const out = await importFromProvider({ ...base({ provider: "microsoft", state: importState("microsoft", "tenant-a", SECRET, NOW) }), fetcher });
  assert.deepEqual(out.messages.map((m) => [m.id, m.subject, m.from.email]), [["imp-o1", "From Outlook", "bo@example.com"]]);
});

test("a state for another mailbox, another provider, a forged or expired state, or no code is refused before any provider call", async () => {
  const cases: Array<[string, Partial<Parameters<typeof importFromProvider>[0]>, string]> = [
    ["another mailbox", { sessionTenantId: "tenant-b" }, "state"],
    ["another provider", { provider: "microsoft" }, "state"],
    ["forged", { state: "google.dGVuYW50LWE.9999999999999.forged" }, "state"],
    ["expired", { now: NOW + 11 * 60_000 }, "state"],
    ["missing state", { state: null }, "state"],
    ["huge state", { state: "x".repeat(5_000) }, "state"],
    ["no code", { code: null }, "code"],
    ["unknown provider", { provider: "yahoo" }, "provider"],
    ["import off", { env: { ...ENV, MAIL_PROVIDER_IMPORT: "off" } }, "provider"],
  ];
  for (const [name, over, reason] of cases) {
    const { calls, fetcher } = fakeProvider();
    await assert.rejects(
      () => importFromProvider({ ...base(over), fetcher }),
      (error: unknown) => error instanceof ImportRefusedError && error.reason === reason,
      name,
    );
    assert.equal(calls.length, 0, `${name}: no provider call`);
  }
});

test("a provider that refuses the code fails the import", async () => {
  const fetcher = (async () => new Response("bad", { status: 400 })) as unknown as typeof fetch;
  await assert.rejects(() => importFromProvider({ ...base(), fetcher }), /refused the code/);
});

test("a huge From header without an address is read in linear time", () => {
  const started = performance.now();
  const [message] = messagesFromGmail([{ id: "x", payload: { headers: [{ name: "From", value: "a".repeat(200_000) }] } }]);
  assert.ok(performance.now() - started < 500);
  assert.equal(message!.from.email, "imported@localhost");
});
