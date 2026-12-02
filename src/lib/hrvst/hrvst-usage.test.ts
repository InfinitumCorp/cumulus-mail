import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { buildCsp } from "../csp.ts";
import { HRVST_APP_ID, appOpenEvent, hrvstUsageTarget, parseUsageUrl, usagePlatform, viewEvent } from "./config.ts";
import type { HrvstUsage } from "./hrvst-usage";
import { HRVST_QUEUE_KEY, createUsageClient } from "./usage-client.ts";

const COLLECTOR = new URL("./hrvst-usage.js", import.meta.url);
/**
 * SHA-256 of Infinitum HRVST src/collector/hrvst-usage.js at d0bcc3d, with LF line endings as git stores it
 * (a Windows checkout may have CRLF). Update only by copying that file again.
 */
const COLLECTOR_SHA256 = "4faa68816382af737bad3b0c9e98519385d317d7b7820dad1a8650088209f797";

test("the collector is the unmodified official HRVST copy", () => {
  const digest = createHash("sha256").update(readFileSync(COLLECTOR, "utf8").replace(/\r\n/g, "\n")).digest("hex");
  assert.equal(digest, COLLECTOR_SHA256);
});

test("usage URL: https only (http just for this machine), no credentials, query or hash; none built in", () => {
  assert.deepEqual(parseUsageUrl("https://hrvst.test/v1/usage/"), { endpoint: "https://hrvst.test/v1/usage", origin: "https://hrvst.test" });
  assert.deepEqual(parseUsageUrl("http://localhost:8787/v1/usage"), { endpoint: "http://localhost:8787/v1/usage", origin: "http://localhost:8787" });
  assert.equal(parseUsageUrl("http://hrvst.test/v1/usage"), null);
  assert.equal(parseUsageUrl("https://a:b@hrvst.test/v1/usage"), null);
  assert.equal(parseUsageUrl("https://hrvst.test/v1/usage?x=1"), null);
  assert.equal(parseUsageUrl("javascript:alert(1)"), null);
  assert.equal(parseUsageUrl("not a url"), null);
  assert.equal(parseUsageUrl(""), null);
  assert.equal(hrvstUsageTarget("us", {}), null);
});

test("the Russia copy uses HRVST_USAGE_URL_RU when set, else the main URL", () => {
  const env = { HRVST_USAGE_URL: "https://hrvst.test/v1/usage", HRVST_USAGE_URL_RU: "https://ru.hrvst.test/v1/usage" };
  assert.equal(hrvstUsageTarget("ru", env)?.origin, "https://ru.hrvst.test");
  assert.equal(hrvstUsageTarget("us", env)?.origin, "https://hrvst.test");
  assert.equal(hrvstUsageTarget("ru", { HRVST_USAGE_URL: env.HRVST_USAGE_URL })?.origin, "https://hrvst.test");
});

test("CSP: connect-src gains the HRVST origin only while configured; scripts never do", () => {
  const off = buildCsp({ nonce: "n" });
  assert.doesNotMatch(off, /hrvst/);
  const on = buildCsp({ nonce: "n", hrvstOrigin: "https://hrvst.test" });
  const connect = on.split("; ").find((d) => d.startsWith("connect-src "));
  assert.match(connect ?? "", / https:\/\/hrvst\.test$/);
  assert.equal(on.split("hrvst.test").length - 1, 1, "only in connect-src");
});

test("view events are HRVST catalog screen.view with the section route only, and only for known sections", () => {
  assert.deepEqual(viewEvent("drive"), { name: "screen.view", props: { route: "/drive" } });
  assert.equal(viewEvent("someone@example.com"), null);
  assert.match(HRVST_APP_ID, /^[a-z][a-z0-9-]{1,40}$/, "HRVST's app id rule");
});

test("app.open carries the platform only: android or ios inside the Capacitor shells, web otherwise", () => {
  assert.equal(usagePlatform({ getPlatform: () => "android" }), "android");
  assert.equal(usagePlatform({ getPlatform: () => "ios" }), "ios");
  assert.equal(usagePlatform({ getPlatform: () => "web" }), "web");
  assert.equal(usagePlatform({ getPlatform: () => "Pixel 9 / Android 15" }), "web", "never a device string");
  assert.equal(usagePlatform(undefined), "web");
  assert.deepEqual(appOpenEvent("ios"), { name: "app.open", props: { platform: "ios" } });
});

/** The real collector in a minimal browser-like context, sending through a recording fetch. */
function loadCollector(opts: { localStorage?: Map<string, string>; offline?: boolean } = {}) {
  const sent: Array<{ url: string; auth: string | null; body: unknown; credentials?: string }> = [];
  const listeners = new Map<string, Array<() => void>>();
  const timers: Array<() => void> = [];
  const store = opts.localStorage;
  const localStorage = store && {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  const window: {
    HRVSTUsage?: unknown;
    localStorage?: typeof localStorage;
    addEventListener(type: string, fn: () => void): void;
    dispatchEvent(event: { type: string }): boolean;
  } = {
    localStorage,
    addEventListener: (type, fn) => void listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    dispatchEvent: (event) => {
      for (const fn of listeners.get(event.type) ?? []) fn();
      return true;
    },
  };
  const context = vm.createContext({
    window,
    document: { addEventListener: () => {}, visibilityState: "visible" },
    fetch: async (url: string, init: { headers: Record<string, string>; body: string; credentials?: string }) => {
      sent.push({ url, auth: init.headers.authorization ?? null, body: JSON.parse(init.body), credentials: init.credentials });
      if (opts.offline) throw new TypeError("Failed to fetch");
      return { ok: true, status: 200, json: async () => ({}) };
    },
    setTimeout: (fn: () => void) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout: () => {},
    Date,
    JSON,
    Promise,
    Error,
    Object,
    String,
    Number,
    Math,
    Array,
    Uint8Array,
  });
  vm.runInContext(readFileSync(COLLECTOR, "utf8"), context);
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    for (const fn of timers.splice(0)) fn();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  return { window, sent, flush, listeners };
}

function tokenFetcher(answers: Array<{ status: number; body?: unknown }>) {
  const calls: string[] = [];
  const fetcher = (async (url: string) => {
    calls.push(String(url));
    const next = answers.shift() ?? { status: 204 };
    return { status: next.status, json: async () => next.body } as Response;
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

test("signed in and configured: the collector starts with the person's token and sends queued events", async () => {
  const browser = loadCollector();
  const { fetcher } = tokenFetcher([
    { status: 200, body: { app: "cumulus-mail", endpoint: "https://hrvst.test/v1/usage", token: "cid-token-1", expiresAt: null } },
  ]);
  const timers: Array<[() => void, number]> = [];
  const client = createUsageClient({
    fetcher,
    loadCollector: async () => browser.window.HRVSTUsage as NonNullable<Window["HRVSTUsage"]>,
    now: () => 0,
    setTimer: (fn, ms) => timers.push([fn, ms]),
    onTokenChange: () => browser.window.dispatchEvent({ type: "cumulus-id" }),
  });
  client.track("screen.view", { route: "/mail" });
  client.track("Not A Name!");
  assert.equal(client.pendingCount(), 1, "an invalid name is not even queued");
  await client.start();
  client.track("mail.send");
  await browser.flush();

  const consents = browser.sent.filter((s) => s.url === "https://hrvst.test/v1/usage/consents");
  const events = browser.sent.filter((s) => s.url === "https://hrvst.test/v1/usage/events");
  assert.ok(consents.length >= 1, "the collection record is created");
  assert.deepEqual(consents[0].body, { app: "cumulus-mail" });
  assert.equal(events.length, 1);
  assert.equal(events[0].auth, "Bearer cid-token-1");
  assert.equal(events[0].credentials, "omit", "no cookies go to HRVST");
  const body = events[0].body as { app: string; events: Array<{ name: string; props?: unknown; eid?: string }> };
  assert.equal(body.app, "cumulus-mail");
  assert.deepEqual(
    body.events.map((e) => [e.name, e.props]),
    [
      ["app.open", { platform: "web" }],
      ["screen.view", { route: "/mail" }],
      ["mail.send", undefined],
    ],
  );
  assert.ok(body.events.every((e) => /^[A-Za-z0-9_-]{15,20}$/.test(e.eid ?? "")), "each event has a dedup id");
  assert.equal(timers.length, 1, "a token refresh is scheduled");
});

test("not configured or signed out: the collector is never loaded and nothing is sent", async () => {
  const { fetcher, calls } = tokenFetcher([{ status: 204 }]);
  let loaded = false;
  const client = createUsageClient({
    fetcher,
    loadCollector: async () => {
      loaded = true;
      throw new Error("should not load");
    },
    now: () => 0,
    setTimer: () => {},
    onTokenChange: () => {},
  });
  client.track("view", { section: "mail" });
  await client.start();
  assert.equal(loaded, false);
  assert.deepEqual(calls, ["/api/hrvst/token"]);
  for (let i = 0; i < 60; i++) client.track("view", { section: "drive" });
  assert.equal(client.pendingCount(), 50, "the waiting list is capped");
});

test("a refreshed token replaces the old one and wakes the collector", async () => {
  const { fetcher } = tokenFetcher([
    { status: 200, body: { app: "cumulus-mail", endpoint: "https://hrvst.test/v1/usage", token: "t1", expiresAt: new Date(10 * 60_000).toISOString() } },
    { status: 200, body: { app: "cumulus-mail", endpoint: "https://hrvst.test/v1/usage", token: "t2", expiresAt: null } },
  ]);
  const timers: Array<[() => void, number]> = [];
  let woken = 0;
  const client = createUsageClient({
    fetcher,
    loadCollector: async () => ({ init: () => ({ track: () => {}, enable: async () => true, isEnabled: () => true }) as unknown as HrvstUsage }),
    now: () => 0,
    setTimer: (fn, ms) => timers.push([fn, ms]),
    onTokenChange: () => woken++,
  });
  await client.start();
  assert.equal(client.currentToken(), "t1");
  assert.equal(timers[0][1], 9 * 60_000, "refreshed a minute before it expires");
  timers[0][0]();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.currentToken(), "t2");
  assert.equal(woken, 1);
});

test("the queue key Cumulus clears at sign-out is the one the real collector keeps unsent events under", async () => {
  const store = new Map<string, string>();
  const browser = loadCollector({ localStorage: store, offline: true });
  let token: string | null = "t1";
  const usage = (browser.window.HRVSTUsage as NonNullable<Window["HRVSTUsage"]>).init({
    app: "cumulus-mail",
    endpoint: "https://hrvst.test/v1/usage",
    token: () => token,
    owner: () => (token ? "cid-1" : null),
    auto: false,
  });
  usage.track("mail.send");
  await browser.flush();
  assert.deepEqual([...store.keys()], [HRVST_QUEUE_KEY], "an unsent event waits on the device under this key");
  assert.match(store.get(HRVST_QUEUE_KEY) ?? "", /mail\.send/);
  token = null;
  browser.window.dispatchEvent({ type: "cumulus-id" });
  assert.equal(store.has(HRVST_QUEUE_KEY), false, "signed out: the collector drops what waits");
});

test("signing out (token refresh answers 204) tells the collector, and clear() forgets everything waiting", async () => {
  const { fetcher } = tokenFetcher([
    { status: 200, body: { app: "cumulus-mail", endpoint: "https://hrvst.test/v1/usage", token: "t1", expiresAt: null } },
    { status: 204 },
  ]);
  const timers: Array<[() => void, number]> = [];
  const changes: Array<string | null> = [];
  let cleared = 0;
  let forgotten = 0;
  const client = createUsageClient({
    fetcher,
    loadCollector: async () => ({ init: () => ({ track: () => {}, clear: () => cleared++ }) as unknown as HrvstUsage }),
    now: () => 0,
    setTimer: (fn, ms) => timers.push([fn, ms]),
    onTokenChange: () => changes.push(client.currentToken()),
    forgetStored: () => forgotten++,
  });
  await client.start();
  timers[0][0]();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(changes, [null], "the collector hears about the sign-out");

  client.clear();
  assert.equal(cleared, 1);
  assert.equal(forgotten, 1);
  assert.equal(client.currentToken(), null);
});

test("clear() before the collector ever started still empties the waiting list and the device store", () => {
  let forgotten = 0;
  const client = createUsageClient({
    fetcher: (async () => ({ status: 204 })) as unknown as typeof fetch,
    loadCollector: async () => {
      throw new Error("not loaded");
    },
    now: () => 0,
    setTimer: () => {},
    onTokenChange: () => {},
    forgetStored: () => forgotten++,
  });
  client.track("mail.send");
  client.clear();
  assert.equal(client.pendingCount(), 0);
  assert.equal(forgotten, 1);
});
