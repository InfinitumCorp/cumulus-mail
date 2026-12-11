import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProviders, validateEntry } from "../../../server/ai/provider-config.mjs";
import { providersFromEnv, createProvider } from "../../../server/ai/provider-clients.mjs";
import { hostsFromEnv, completeOpen } from "./open-models.ts";

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const MSG: { role: "system" | "user"; content: string }[] = [{ role: "system", content: "sys" }, { role: "user", content: "hi" }];
const entry = (o: object = {}) => ({ name: "mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1", apiKeyEnv: "MISTRAL_API_KEY", smart: ["m-large"], fast: ["m-small"], priority: 20, ...o });
const ENV = { MISTRAL_API_KEY: "secret-1", ANT_KEY: "secret-2" };

test("parse and validate entries; a bad entry is skipped with one warning", () => {
  const warns: string[] = [];
  const env = { ...ENV, AI_PROVIDERS_JSON: JSON.stringify([entry(), { name: "bad", kind: "nope", baseUrl: "https://x.y" }, entry({ name: "off", enabled: false }), entry({ name: "mistral" })]) };
  const list = parseProviders(env, { warn: (m: string) => warns.push(m) });
  assert.deepEqual(list.map((p) => p.name), ["mistral"]);
  assert.equal(warns.length, 2);
  assert.ok(warns.every((w) => !w.includes("secret-1")));
  assert.deepEqual(parseProviders({ AI_PROVIDERS_JSON: "{oops" }, { warn: (m: string) => warns.push(m) }), []);
  const fromFile = parseProviders({ ...ENV, AI_PROVIDERS_FILE: "p.json" }, { readFile: () => JSON.stringify([entry({ name: "f" })]) });
  assert.equal(fromFile[0]!.name, "f");
  assert.equal(validateEntry(entry({ smart: undefined }), ENV)!.smart, "auto");
});

test("literal keys are rejected, and never logged", () => {
  const bad = [
    entry({ apiKey: "sk-live-abcdefghijklmnopqrstuvwxyz123456" }),
    entry({ apiKeyEnv: "sk-live-abcdefghijklmnopqrstuvwxyz123456" }),
    entry({ headers: { Authorization: "Bearer abc" } }),
    entry({ headers: { "x-thing": "sk-abcdefghijklmnopqrstuvwxyz1234567890" } }),
    entry({ baseUrl: "https://user:pass@api.mistral.ai/v1" }),
    entry({ apiKeyEnv: "UNSET_VAR" }),
  ];
  for (const b of bad) assert.throws(() => validateEntry(b, ENV));
  const warns: string[] = [];
  parseProviders({ ...ENV, AI_PROVIDERS_JSON: JSON.stringify(bad) }, { warn: (m: string) => warns.push(m) });
  assert.equal(warns.length, bad.length);
  assert.ok(warns.every((w) => !/sk-live|secret-1|Bearer abc|pass@/.test(w)));
});

test("openai adapter: bearer key, chat completions, thought stripping", async () => {
  let seen: { url: string; auth: string | null; body: any } | null = null;
  const f = (async (url: string, init: RequestInit) => {
    seen = { url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) };
    return json({ choices: [{ message: { content: "<thought>x</thought>Hello" } }] });
  }) as typeof fetch;
  const [p] = providersFromEnv({ ...ENV, AI_PROVIDERS_JSON: JSON.stringify([entry()]) }, { fetch: f });
  assert.equal(await p!.chat(MSG, { tier: "fast", maxTokens: 50 }), "Hello");
  assert.equal(seen!.url, "https://api.mistral.ai/v1/chat/completions");
  assert.equal(seen!.auth, "Bearer secret-1");
  assert.deepEqual([seen!.body.model, seen!.body.max_tokens], ["m-small", 50]);
});

test("anthropic adapter: x-api-key, version header, system split out", async () => {
  let seen: { url: string; h: Headers; body: any } | null = null;
  const f = (async (url: string, init: RequestInit) => {
    seen = { url, h: new Headers(init.headers), body: JSON.parse(String(init.body)) };
    return json({ content: [{ type: "text", text: "Hi " }, { type: "text", text: "there" }] });
  }) as typeof fetch;
  const cfg = entry({ name: "claude", kind: "anthropic", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANT_KEY", smart: ["claude-x"] });
  const p = createProvider(validateEntry(cfg, ENV), { fetch: f });
  assert.equal(await p.chat(MSG), "Hi there");
  assert.equal(seen!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(seen!.h.get("x-api-key"), "secret-2");
  assert.equal(seen!.h.get("anthropic-version"), "2023-06-01");
  assert.equal(seen!.body.system, "sys");
  assert.deepEqual(seen!.body.messages, [{ role: "user", content: "hi" }]);
  assert.ok(seen!.body.max_tokens > 0);
});

test("auto discovers models via GET /models (no key needed for local Ollama)", async () => {
  const used: string[] = [];
  const f = (async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/models")) return json({ data: [{ id: "nomic-embed-text" }, { id: "llama3.1" }] });
    used.push(JSON.parse(String(init.body)).model);
    return json({ choices: [{ message: { content: "ok" } }] });
  }) as typeof fetch;
  const p = createProvider(validateEntry({ name: "ollama", baseUrl: "http://localhost:11434/v1", smart: "auto", fast: "auto" }, {}), { fetch: f });
  assert.equal(await p.chat(MSG), "ok");
  assert.deepEqual(used, ["llama3.1"]);
});

test("priority orders custom providers among the built-ins; Google stays first", () => {
  const env = {
    ...ENV, GEMINI_API_KEY: "g", OMNIROUTE_API_KEY: "o", GROQ_API_KEY: "q",
    AI_PROVIDERS_JSON: JSON.stringify([entry({ name: "late", priority: 99 }), entry({ name: "early", priority: 20 }), entry({ name: "first", priority: 5 })]),
  };
  assert.deepEqual(hostsFromEnv(env).map((h) => h.name), ["first", "google", "early", "omniroute", "groq", "late"]);
  assert.deepEqual(hostsFromEnv({ ...env, AI_PROVIDERS_JSON: JSON.stringify([entry({ name: "d", priority: undefined })]) }).map((h) => h.name), ["google", "omniroute", "groq", "d"]);
});

test("failover: a failing custom provider hands the request to the next one", async () => {
  const env = { ...ENV, OMNIROUTE_API_KEY: "o", AI_PROVIDERS_JSON: JSON.stringify([entry({ priority: 20 })]) };
  const f = (async (url: string) => (String(url).includes("mistral") ? json({ error: "down" }, 503) : json({ choices: [{ message: { content: "from omniroute" } }] }))) as typeof fetch;
  const r = await completeOpen(hostsFromEnv(env), "s", "u", { fetchImpl: f, hedgeMs: 0 });
  assert.deepEqual([r.text, r.host], ["from omniroute", "omniroute"]);
  const { chatFromEnv } = await import("../../../server/search/search.mjs");
  assert.equal(await chatFromEnv(env, { fetch: f })!(MSG), "from omniroute");
});
