import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  categorize,
  oneClickUnsubscribe,
  safeUnsubscribeUrl,
  subscriptions,
  unsubscribeOptions,
} from "./categories.ts";
import { openMailbox } from "./mailbox.ts";
import type { MailMessage } from "./model.ts";
import { insertMessage, readSettings } from "./records.ts";
import { defaultSettings, noteUnsubscribed, sanitizeSettings } from "./settings.ts";
import { createHarness, profile } from "./test-support.ts";
import { unsubscribeMessage } from "./unsubscribe.ts";

function mail(id: string, from: string, headers: Record<string, string> = {}, extra: Partial<MailMessage> = {}): MailMessage {
  return {
    id,
    threadId: id,
    folder: "inbox",
    from: { name: from.split("@")[0]!, email: from },
    to: [{ name: "Ada", email: "ada@cumuluscloud.app" }],
    cc: [],
    subject: `Subject ${id}`,
    body: "Hello",
    at: "2026-11-10T10:00:00.000Z",
    unread: true,
    starred: false,
    labels: [],
    headers,
    ...extra,
  };
}

test("a person writing directly stays Primary", () => {
  assert.equal(categorize(mail("p1", "leah@cumuluscloud.app")), "primary");
  assert.equal(categorize(mail("p2", "jordan@vyral.example", {}, { headers: undefined })), "primary");
  assert.equal(categorize(mail("p3", "jordan@vyral.example", { "auto-submitted": "no" })), "primary");
});

test("list and automated mail is Updates", () => {
  assert.equal(categorize(mail("u1", "builds@ci.example", { "list-id": "<builds.ci.example>" })), "updates");
  assert.equal(categorize(mail("u2", "x@bank.example", { precedence: "bulk" })), "updates");
  assert.equal(categorize(mail("u3", "x@shop.example", { "auto-submitted": "auto-generated" })), "updates");
  assert.equal(categorize(mail("u4", "no-reply@accounts.example")), "updates");
  assert.equal(categorize(mail("u5", "notifications+abc@service.example")), "updates");
});

test("marketing list mail is Promotions", () => {
  const unsub = { "list-unsubscribe": "<https://shop.example/u?id=1>" };
  assert.equal(categorize(mail("m1", "deals@shop.example", unsub, { subject: "Black Friday: 40% off everything" })), "promotions");
  assert.equal(categorize(mail("m2", "hello@brand.example", { ...unsub, "x-mailchimp-campaign": "abc" })), "promotions");
  assert.equal(categorize(mail("m3", "hello@brand.example", { precedence: "junk" })), "promotions");
  // Promotional words alone, without any list signal, do not move a personal email.
  assert.equal(categorize(mail("m4", "friend@example.org", {}, { subject: "Found a great deal on flights" })), "primary");
});

test("social networks are Social", () => {
  assert.equal(categorize(mail("s1", "notification@facebookmail.com", { "list-unsubscribe": "<https://facebook.com/u>" })), "social");
  assert.equal(categorize(mail("s2", "messages-noreply@linkedin.com")), "social");
  assert.equal(categorize(mail("s3", "x@mailer.example", { "x-linkedin-class": "INVITE" })), "social");
  assert.equal(categorize(mail("s4", "x@lists.example", { "list-id": "Group <group.meetup.com>" })), "social");
});

test("List-Unsubscribe parsing prefers RFC 8058 one-click, then mailto, then a link", () => {
  const both = {
    "list-unsubscribe": "<mailto:leave@lists.example?subject=Remove%20me>, <https://lists.example/u/123>",
    "list-unsubscribe-post": "List-Unsubscribe=One-Click",
  };
  const options = unsubscribeOptions(both);
  assert.deepEqual(options[0], { kind: "one-click", url: "https://lists.example/u/123" });
  assert.deepEqual(options[1], { kind: "mailto", address: "leave@lists.example", subject: "Remove me", body: "" });

  const noPost = unsubscribeOptions({ "list-unsubscribe": "<https://lists.example/u/123>, <mailto:leave@lists.example>" });
  assert.equal(noPost[0]?.kind, "mailto");
  assert.equal(noPost[1]?.kind, "link");

  // http (not https), javascript: and malformed targets are ignored.
  assert.deepEqual(unsubscribeOptions({ "list-unsubscribe": "<http://x.example/u>, <javascript:alert(1)>, <mailto:not an address>" }), []);
  assert.deepEqual(unsubscribeOptions(undefined), []);
  assert.equal(unsubscribeOptions({ "list-unsubscribe": "<mailto:a@b.example?subject=x%0D%0ABcc:%20c@d.example>" })[0]?.kind, "mailto");
  assert.equal(
    (unsubscribeOptions({ "list-unsubscribe": "<mailto:a@b.example?subject=x%0D%0ABcc:%20c@d.example>" })[0] as { subject: string }).subject.includes("\n"),
    false,
  );
});

test("subscriptions group by List-Id, else sender, newest option wins", () => {
  const rows = subscriptions(
    [
      mail("a1", "news@paper.example", { "list-id": "Daily <daily.paper.example>", "list-unsubscribe": "<mailto:out@paper.example>" }, { at: "2026-11-01T00:00:00.000Z" }),
      mail("a2", "editor@paper.example", {
        "list-id": "<daily.paper.example>",
        "list-unsubscribe": "<https://paper.example/u>",
        "list-unsubscribe-post": "List-Unsubscribe=One-Click",
      }, { at: "2026-11-05T00:00:00.000Z", unread: false }),
      mail("b1", "deals@shop.example", { "list-unsubscribe": "<https://shop.example/u>" }, { at: "2026-11-03T00:00:00.000Z" }),
      mail("c1", "leah@cumuluscloud.app"),
      mail("d1", "deals@shop.example", { "list-unsubscribe": "<https://shop.example/u>" }, { folder: "trash" }),
      mail("e1", "ada@cumuluscloud.app", { "list-id": "<self.example>" }),
    ],
    "ada@cumuluscloud.app",
  );
  assert.deepEqual(rows.map((row) => [row.key, row.count, row.unread, row.messageId]), [
    ["daily.paper.example", 2, 1, "a2"],
    ["deals@shop.example", 1, 1, "b1"],
  ]);
  assert.equal(rows[0]?.option?.kind, "one-click");
  assert.equal(rows[1]?.option?.kind, "link");
});

test("one-click unsubscribe only POSTs to public https hosts, as RFC 8058 says", async () => {
  for (const bad of [
    "http://lists.example/u",
    "https://localhost/u",
    "https://127.0.0.1/u",
    "https://[::1]/u",
    "https://intranet/u",
    "https://db.internal/u",
    "https://lists.example:8443/u",
    "https://user:pw@lists.example/u",
    "not a url",
  ]) {
    assert.equal(safeUnsubscribeUrl(bad), null, bad);
  }
  assert.equal(safeUnsubscribeUrl("https://lists.example/u?id=1")?.hostname, "lists.example");

  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  const publicDns = async () => ["93.184.216.34"];
  assert.deepEqual(await oneClickUnsubscribe("https://lists.example/u?id=1", fakeFetch, 10_000, publicDns), { ok: true, status: 202 });
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal(calls[0]?.init.body, "List-Unsubscribe=One-Click");
  assert.equal(calls[0]?.init.redirect, "manual");
  assert.equal(calls[0]?.init.credentials, "omit");
  await assert.rejects(() => oneClickUnsubscribe("https://127.0.0.1/u", fakeFetch, 10_000, publicDns), /not allowed/);
  assert.equal(calls.length, 1);
});

test("settings remember unsubscribed lists, deduplicated and capped", () => {
  let settings = noteUnsubscribed(defaultSettings(), "Daily.Paper.Example", "one-click", new Date("2026-11-01T00:00:00Z"));
  settings = noteUnsubscribed(settings, "daily.paper.example", "mailto", new Date("2026-11-02T00:00:00Z"));
  assert.deepEqual(settings.unsubscribed, [{ key: "daily.paper.example", at: "2026-11-02T00:00:00.000Z", method: "mailto" }]);
  assert.deepEqual(sanitizeSettings({ unsubscribed: [{ key: "x", at: "y", method: "bogus" }, { key: "Ok", at: "t", method: "link" }] }).unsubscribed, [
    { key: "ok", at: "t", method: "link" },
  ]);
  assert.deepEqual(sanitizeSettings({}).unsubscribed, []);
});

let harness: Awaited<ReturnType<typeof createHarness>>;

before(async () => {
  harness = await createHarness();
});

after(async () => {
  await harness.close();
});

test("the server unsubscribes with the URL from the stored message, not the caller", async () => {
  const { db } = harness;
  const ada = profile("cat-ada", "ada.cat@cumuluscloud.app", "Ada");
  await openMailbox(db, "cat-ada", ada);
  await insertMessage(db, "cat-ada", mail("list-1", "news@paper.example", {
    "list-id": "<daily.paper.example>",
    "list-unsubscribe": "<https://paper.example/u/abc>",
    "list-unsubscribe-post": "List-Unsubscribe=One-Click",
  }), null);
  await insertMessage(db, "cat-ada", mail("list-2", "deals@shop.example", { "list-unsubscribe": "<mailto:out@shop.example?subject=stop>" }), null);
  await insertMessage(db, "cat-ada", mail("plain-1", "leah@cumuluscloud.app"), null);

  const urls: string[] = [];
  const fakeFetch = (async (url: string) => {
    urls.push(url);
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;

  const publicDns = async () => ["93.184.216.34"];
  assert.deepEqual(await unsubscribeMessage(db, "cat-ada", "list-1", fakeFetch, publicDns), { method: "one-click", ok: true, status: 200 });
  assert.deepEqual(urls, ["https://paper.example/u/abc"]);
  const settings = await readSettings(db, "cat-ada");
  assert.deepEqual(settings.unsubscribed.map((item) => [item.key, item.method]), [["daily.paper.example", "one-click"]]);

  const mailto = await unsubscribeMessage(db, "cat-ada", "list-2", fakeFetch, publicDns);
  assert.equal(mailto.method, "mailto");
  assert.deepEqual(await unsubscribeMessage(db, "cat-ada", "plain-1", fakeFetch, publicDns), { method: "none" });
  await assert.rejects(() => unsubscribeMessage(db, "cat-ada", "missing", fakeFetch, publicDns), /gone/);
  assert.equal(urls.length, 1);
});

test("a public-looking name that resolves to a private or metadata address is refused before any request", async () => {
  const { assertPublicHost, isPublicAddress } = await import("./categories.ts");
  for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "198.18.0.1", "192.0.2.5", "::1", "::", "fe80::1", "fd00::1", "fc00::1", "ff02::1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", "::127.0.0.1", "2001:db8::1", "not-an-ip"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ["93.184.216.34", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  const calls: string[] = [];
  const fetcher = (async (url: string) => {
    calls.push(url);
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const rebind = async () => ["93.184.216.34", "169.254.169.254"];
  await assert.rejects(() => oneClickUnsubscribe("https://unsub.attacker.example/u", fetcher, 10_000, rebind), /private network/);
  await assert.rejects(() => oneClickUnsubscribe("https://unsub.attacker.example/u", fetcher, 10_000, async () => []), /does not resolve/);
  await assert.rejects(
    () =>
      oneClickUnsubscribe("https://unsub.attacker.example/u", fetcher, 10_000, async () => {
        throw new Error("ENOTFOUND");
      }),
    /does not resolve/,
  );
  assert.deepEqual(calls, []);
  await assertPublicHost("ok.example", async () => ["1.1.1.1"]);
});

// Bounded: if the request is routed anywhere but the pinned address (e.g. an environment proxy), the local
// server never sees the hello; that must fail the test, not hang the whole suite.
test("one-click on Node connects to the address that was checked, not a second DNS answer", { timeout: 15_000 }, async () => {
  const { pinnedLookup, nodePinnedPost } = await import("./categories.ts");
  const v4: unknown[] = [];
  pinnedLookup("93.184.216.34")("x.example", { all: true }, (...args) => v4.push(args));
  pinnedLookup("93.184.216.34")("x.example", {}, (...args) => v4.push(args));
  pinnedLookup("2606:4700::1111")("x.example", 0, (...args) => v4.push(args));
  assert.deepEqual(v4, [
    [null, [{ address: "93.184.216.34", family: 4 }]],
    [null, "93.184.216.34", 4],
    [null, "2606:4700::1111", 6],
  ]);

  // Resolving twice would let a rebinding name answer public for the check and private for the request.
  let lookups = 0;
  const rebinding = async () => (++lookups === 1 ? ["93.184.216.34"] : ["169.254.169.254"]);
  const seen: Array<{ host: string; address: string; body: string }> = [];
  const pinned = async (url: URL, address: string, body: string) => {
    seen.push({ host: url.hostname, address, body });
    return 202;
  };
  assert.deepEqual(await oneClickUnsubscribe("https://unsub.rebind.example/u", null, 10_000, rebinding, pinned), { ok: true, status: 202 });
  assert.deepEqual(seen, [{ host: "unsub.rebind.example", address: "93.184.216.34", body: "List-Unsubscribe=One-Click" }]);
  assert.equal(lookups, 1);

  // The real transport: the TLS hello lands on the pinned address and still names the URL's host (SNI).
  const net = await import("node:net");
  const hello = await new Promise<string>((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.once("data", (chunk) => {
        resolve(chunk.toString("latin1"));
        socket.destroy();
        server.close();
      });
    });
    server.listen(0, "127.0.0.1", async () => {
      const port = (server.address() as { port: number }).port;
      const post = await nodePinnedPost();
      assert.ok(post);
      post(new URL(`https://unsub.rebind.example:${port}/u`), "127.0.0.1", "x", AbortSignal.timeout(5_000)).then(
        () => reject(new Error("expected the TLS handshake to fail")),
        () => undefined,
      );
    });
  });
  assert.match(hello, /unsub\.rebind\.example/);
});

test("on Workers the DNS check is left to the platform and the POST goes through fetch; on Node each checked address is tried", async () => {
  const { systemResolver } = await import("./categories.ts");
  assert.equal(await systemResolver("lists.example", { CUMULUS_RUNTIME: "cloudflare" }), null);

  // No resolver answer (Workers): the injected fetch is used, never a pinned socket.
  const calls: string[] = [];
  const viaFetch = (async (url: string) => {
    calls.push(url);
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  assert.deepEqual(await oneClickUnsubscribe("https://lists.example/u", viaFetch, 10_000, async () => null as never), { ok: true, status: 200 });
  assert.deepEqual(calls, ["https://lists.example/u"]);

  // Node: the first checked address does not connect, the second answers.
  const tried: string[] = [];
  const pinned = async (_url: URL, address: string) => {
    tried.push(address);
    if (address === "2606:4700::1111") throw Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" });
    return 202;
  };
  const dual = async () => ["2606:4700::1111", "93.184.216.34"];
  assert.deepEqual(await oneClickUnsubscribe("https://lists.example/u", null, 10_000, dual, pinned), { ok: true, status: 202 });
  assert.deepEqual(tried, ["2606:4700::1111", "93.184.216.34"]);
  await assert.rejects(() => oneClickUnsubscribe("https://lists.example/u", null, 10_000, async () => ["2606:4700::1111"], pinned), /ENETUNREACH/);
});

test("a List-Unsubscribe mailto with a malformed escape is skipped, not thrown", () => {
  const options = unsubscribeOptions({ "list-unsubscribe": "<mailto:%E0%A4%A@x.com>, <https://list.example/u/1>" });
  assert.deepEqual(options, [{ kind: "link", url: "https://list.example/u/1" }]);
});
