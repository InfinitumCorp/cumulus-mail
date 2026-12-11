import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoogleFree, googleFromEnv, rankModels, stripThoughts, createThoughtStripper, GoogleUnavailable } from "../../../server/google/google-free.mjs";
import { hostsFromEnv } from "./open-models.ts";

const m = (name: string, methods = ["generateContent"]) => ({ name: `models/${name}`, supportedGenerationMethods: methods });
const LIST = { models: [
  m("gemini-2.5-pro"), m("gemini-2.5-flash"), m("gemini-2.5-flash-lite"), m("gemini-3-pro-preview"), m("gemini-3-flash-preview"),
  m("gemma-3-27b-it"), m("gemma-3-4b-it"), m("text-embedding-004", ["embedContent"]), m("gemini-2.5-flash-preview-tts"), m("gemini-live-2.5-flash"),
] };
const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers });
const reply = (t: string) => json({ choices: [{ message: { content: t } }] });

const LIVE = { models: [
  m("gemini-pro-latest"), m("gemini-3.1-pro-preview"), m("gemini-flash-latest"), m("gemini-3.8-flash"), m("gemini-3.5-flash-lite"),
  m("gemini-flash-lite-latest"), m("gemini-4-hydrogen"), m("gemini-4-argon"), m("gemma-4-31b-it"), m("gemma-4-26b-a4b-it"),
  m("gemini-3.1-flash-tts-preview"), m("gemini-3-pro-image-preview"), m("nano-banana-pro-preview"), m("lyria-3-clip"), m("gemini-3-omni-flash"),
  m("gemini-3-flash-transcribe"), m("gemini-robotics-er-1.5"), m("gemini-2.5-computer-use-preview"), m("gemini-antigravity-1"),
  m("deep-research-pro-preview"), m("gemini-3-pro-customtools"), m("gemini-embedding-001"), m("gemini-live-3-flash"), m("gemini-3-flash-audio"),
] };

test("filter drops every non-chat model", () => {
  const all = [...rankModels(LIVE).smart, ...rankModels(LIVE).fast];
  assert.equal(all.some((id) => /tts|image|nano-banana|lyria|omni|transcribe|robotics|computer-use|antigravity|deep-research|customtools|embedding|live|audio/.test(id)), false);
});

test("new order: best = gemini 4, flash, pro, gemma 31b, lite, gemma 26b; auto = lite first", () => {
  const r = rankModels(LIVE);
  assert.deepEqual(r.smart, ["gemini-4-argon", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-flash-latest", "gemini-3.1-pro-preview", "gemini-pro-latest",
    "gemma-4-31b-it", "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it"]);
  assert.deepEqual(r.fast, ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it", "gemma-4-31b-it", "gemini-3.8-flash", "gemini-flash-latest"]);
});

test("ranking: stable beats preview within a version", () => {
  const r = rankModels({ models: [m("gemini-3-flash-preview"), m("gemini-3-flash"), m("gemini-3-pro-preview")] });
  assert.deepEqual(r.smart, ["gemini-3-flash", "gemini-3-flash-preview", "gemini-3-pro-preview"]);
});

test("zero-quota 429 cools the model for 24 hours", async () => {
  let t = 0;
  const used: string[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("/models")) return json({ models: [m("gemini-3.1-pro-preview"), m("gemini-3.5-flash-lite")] });
    const model = JSON.parse(String(init?.body)).model;
    used.push(model);
    return model.includes("pro") ? json({ error: { message: "Quota exceeded ... limit: 0, model: gemini-3.1-pro" } }, 429) : reply("ok");
  }) as typeof fetch;
  const g = createGoogleFree({ apiKey: "k", fetch: f, now: () => t });
  await g.chat([{ role: "user", content: "x" }]);
  t = 23 * 3600_000;
  await g.chat([{ role: "user", content: "x" }]);
  assert.equal(used.filter((x) => x.includes("pro")).length, 1, "still cooling after 23 h");
  t = 25 * 3600_000;
  await g.chat([{ role: "user", content: "x" }]);
  assert.equal(used.filter((x) => x.includes("pro")).length, 2, "retried after 24 h");
});

test("503 high demand cools about a minute and moves on", async () => {
  let t = 0;
  const used: string[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("/models")) return json({ models: [m("gemini-4-hydrogen"), m("gemini-3.5-flash-lite")] });
    const model = JSON.parse(String(init?.body)).model;
    used.push(model);
    return model === "gemini-4-hydrogen" ? json({ error: { message: "high demand" } }, 503) : reply("ok");
  }) as typeof fetch;
  const g = createGoogleFree({ apiKey: "k", fetch: f, now: () => t });
  assert.equal(await g.chat([{ role: "user", content: "x" }]), "ok");
  assert.deepEqual(used, ["gemini-4-hydrogen", "gemini-3.5-flash-lite"]);
  t = 30_000;
  await g.chat([{ role: "user", content: "x" }]);
  assert.equal(used.length, 3, "still cooling at 30 s");
  t = 61_000;
  await g.chat([{ role: "user", content: "x" }]);
  assert.equal(used[3], "gemini-4-hydrogen");
});

test("Gemma thought blocks are stripped, whole and streamed", async () => {
  assert.equal(stripThoughts("<thought>hmm\nplan</thought>\nAnswer"), "Answer");
  assert.equal(stripThoughts("<think>a</think>Hi <think>b</think>there"), "Hi there");
  const run = (chunks: string[]) => { const p = createThoughtStripper(); return chunks.map((c, i) => p(c, i === chunks.length - 1)).join(""); };
  assert.equal(run(["<tho", "ught>re", "asoning</thou", "ght>\nHel", "lo"]), "Hello");
  assert.equal(run(["Plain ", "text"]), "Plain text");
  const f = (async (url: string) => (String(url).includes("/models") ? json({ models: [m("gemma-4-31b-it")] }) : reply("<thought>x</thought>Final"))) as typeof fetch;
  assert.equal(await createGoogleFree({ apiKey: "k", fetch: f }).chat([{ role: "user", content: "x" }]), "Final");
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
    return model === "gemini-3-flash-preview" ? json({ error: { status: "RESOURCE_EXHAUSTED" } }, 429, { "retry-after": "5" }) : reply("hi");
  }) as typeof fetch;
  const g = createGoogleFree({ apiKey: "k", fetch: f });
  assert.equal(await g.chat([{ role: "user", content: "x" }]), "hi");
  assert.deepEqual(used, ["gemini-3-flash-preview", "gemini-2.5-flash"]);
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
