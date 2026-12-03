import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoogleFree, googleFromEnv, rankModels, GoogleUnavailable } from "../../../server/google/google-free.mjs";
import { hostsFromEnv } from "./open-models.ts";

const m = (name: string, methods = ["generateContent"]) => ({ name: `models/${name}`, supportedGenerationMethods: methods });
const LIST = { models: [
  m("gemini-2.5-pro"), m("gemini-2.5-flash"), m("gemini-2.5-flash-lite"), m("gemini-3-pro-preview"), m("gemini-3-flash-preview"),
  m("gemma-3-27b-it"), m("gemma-3-4b-it"), m("text-embedding-004", ["embedContent"]), m("gemini-2.5-flash-preview-tts"), m("gemini-live-2.5-flash"),
] };
const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers });
const reply = (t: string) => json({ choices: [{ message: { content: t } }] });

test("ranking: pro, flash, gemma for best; lite, flash, gemma for auto; junk dropped", () => {
  const r = rankModels(LIST);
  assert.deepEqual(r.smart, ["gemini-3-pro-preview", "gemini-2.5-pro", "gemini-3-flash-preview", "gemini-2.5-flash", "gemma-3-27b-it", "gemma-3-4b-it"]);
  assert.deepEqual(r.fast.slice(0, 3), ["gemini-2.5-flash-lite", "gemini-3-flash-preview", "gemini-2.5-flash"]);
});

test("no key = provider absent", () => {
  assert.equal(googleFromEnv({}), null);
  assert.deepEqual(hostsFromEnv({}), []);
  assert.equal(hostsFromEnv({ GEMINI_API_KEY: "k", OMNIROUTE_API_KEY: "o" })[0]!.name, "google");
  assert.equal(hostsFromEnv({ GEMINI_API_KEY: "k", OMNIROUTE_API_KEY: "o" })[1]!.name, "omniroute");
});

test("429 fails over to the next ranked model", async () => {
  const used: string[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("/models")) return json(LIST);
    const model = JSON.parse(String(init?.body)).model;
    used.push(model);
    return model === "gemini-3-pro-preview" ? json({ error: { status: "RESOURCE_EXHAUSTED" } }, 429, { "retry-after": "5" }) : reply("hi");
  }) as typeof fetch;
  const g = createGoogleFree({ apiKey: "k", fetch: f });
  assert.equal(await g.chat([{ role: "user", content: "x" }]), "hi");
  assert.deepEqual(used, ["gemini-3-pro-preview", "gemini-2.5-pro"]);
  await g.chat([{ role: "user", content: "x" }]);
  assert.equal(used.length, 3, "the cooled model is skipped next time");
});

test("geo-block fails over and cools Google for an hour", async () => {
  const t = 0;
  let calls = 0;
  const f = (async (url: string) => {
    if (String(url).includes("/models")) return json(LIST);
    calls++;
    return json({ error: { message: "User location is not supported for the API use." } }, 400);
  }) as typeof fetch;
  const g = createGoogleFree({ apiKey: "k", fetch: f, now: () => t });
  await assert.rejects(g.chat([{ role: "user", content: "x" }]), GoogleUnavailable);
  await assert.rejects(g.chat([{ role: "user", content: "x" }]), GoogleUnavailable);
  assert.equal(calls, 1);
});

test("list failure uses the static fallback; search answers fall through to the next provider", async () => {
  const { chatFromEnv } = await import("../../../server/search/search.mjs");
  const f = (async (url: string) => {
    const u = String(url);
    if (u.includes("generativelanguage")) return json({}, 503);
    return reply("from omniroute");
  }) as typeof fetch;
  const chat = chatFromEnv({ GEMINI_API_KEY: "k", OMNIROUTE_API_KEY: "o" }, { fetch: f })!;
  assert.equal(await chat([{ role: "user", content: "x" }]), "from omniroute");
  const only = chatFromEnv({ GEMINI_API_KEY: "k" }, { fetch: f })!;
  await assert.rejects(only([{ role: "user", content: "x" }]));
});
