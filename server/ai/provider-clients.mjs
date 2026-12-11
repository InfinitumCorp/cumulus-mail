// Neutral chat clients for config-defined providers. One interface for every kind:
//   chat(messages: {role, content}[], { tier, maxTokens, temperature, signal }) -> text
// Same failover rules as Google: a failing model is cooled (429 by Retry-After, 404 10 min, other 60 s,
// network 30 s) and the next model is tried; when none answers, ProviderUnavailable is thrown.
import { createGoogleFree, stripThoughts } from "../google/google-free.mjs";
import { parseProviders } from "./provider-config.mjs";

export class ProviderUnavailable extends Error {}
const LIST_TTL = 6 * 3600_000;

const openai = {
  url: (c) => `${c.baseUrl}/chat/completions`,
  headers: (c) => ({ ...(c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}) }),
  body: (model, messages, o) => ({ model, messages, ...(o.maxTokens ? { max_tokens: o.maxTokens } : {}), ...(o.temperature != null ? { temperature: o.temperature } : {}), stream: false }),
  text: (b) => {
    const c = b?.choices?.[0]?.message?.content;
    return typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "";
  },
  models: (c) => ({ url: `${c.baseUrl}/models`, headers: openai.headers(c) }),
};

const anthropic = {
  url: (c) => `${c.baseUrl.replace(/\/v1$/, "")}/v1/messages`,
  headers: (c) => ({ "x-api-key": c.apiKey, "anthropic-version": "2023-06-01" }),
  body: (model, messages, o) => {
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const rest = messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content }));
    return { model, max_tokens: o.maxTokens || 1024, ...(system ? { system } : {}), messages: rest, ...(o.temperature != null ? { temperature: Math.min(1, o.temperature) } : {}) };
  },
  text: (b) => (Array.isArray(b?.content) ? b.content.map((p) => (p?.type === "text" ? p.text : "")).join("") : ""),
  models: (c) => ({ url: `${c.baseUrl.replace(/\/v1$/, "")}/v1/models`, headers: anthropic.headers(c) }),
};
const ADAPTERS = { openai, anthropic };

function createHttpClient(cfg, { fetch: fetchImpl, now = () => Date.now(), timeoutMs = 30_000 } = {}) {
  const a = ADAPTERS[cfg.kind];
  const doFetch = fetchImpl ?? ((...x) => globalThis.fetch(...x));
  const cool = new Map();
  let cached = null;
  const send = (url, headers, init = {}, signal) =>
    doFetch(url, { ...init, headers: { "content-type": "application/json", ...cfg.headers, ...headers }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });

  async function discover() {
    if (cached && now() - cached.at < LIST_TTL) return cached.ids;
    let ids = [];
    try {
      const { url, headers } = a.models(cfg);
      const res = await send(url, headers);
      if (res.ok) ids = ((await res.json())?.data ?? []).map((m) => String(m?.id ?? "")).filter((id) => id && !/embed|tts|whisper|image|moderation|audio|rerank/i.test(id));
    } catch { /* fall through to the default */ }
    if (!ids.length && cfg.kind === "openai") ids = ["auto"]; // OmniRoute-style routers accept "auto"
    cached = { at: now(), ids };
    return ids;
  }
  const models = async (tier) => {
    const v = cfg[tier === "fast" ? "fast" : "smart"];
    return v === "auto" ? discover() : v;
  };

  async function chat(messages, { tier = "smart", maxTokens, temperature, signal } = {}) {
    const errors = [];
    let tried = 0;
    for (const model of await models(tier)) {
      if ((cool.get(model) ?? 0) > now()) continue;
      if (tried++ >= 5) break;
      let res;
      try {
        res = await send(a.url(cfg), a.headers(cfg), { method: "POST", body: JSON.stringify(a.body(model, messages, { maxTokens, temperature })) }, signal);
      } catch {
        if (signal?.aborted) throw new ProviderUnavailable("aborted");
        cool.set(model, now() + 30_000);
        errors.push(`${model}: network`);
        continue;
      }
      if (!res.ok) {
        const retry = Number(res.headers?.get?.("retry-after")) || 0;
        const wait = res.status === 404 ? 600_000 : res.status === 429 ? Math.max(30_000, retry * 1000) : retry ? retry * 1000 : 60_000;
        cool.set(model, now() + wait);
        errors.push(`${model}: HTTP ${res.status}`);
        continue;
      }
      const out = stripThoughts(a.text(await res.json().catch(() => null)));
      if (out) return out;
      errors.push(`${model}: empty`);
    }
    throw new ProviderUnavailable(`${cfg.name}: ${errors.join("; ") || "no model available"}`);
  }
  return { chat };
}

/** A client for one validated config entry. */
export function createProvider(cfg, opts = {}) {
  let inner;
  if (cfg.kind === "gemini") {
    const g = createGoogleFree({ apiKey: cfg.apiKey, env: {}, fetch: opts.fetch, now: opts.now });
    inner = { chat: (m, o) => g.chat(m, o) };
  } else inner = createHttpClient(cfg, opts);
  return { name: cfg.name, kind: cfg.kind, priority: cfg.priority, chat: inner.chat };
}

const shared = new Map();

/** Config-defined providers from the environment, sorted by priority (stable). Cooldown state persists per config. */
export function providersFromEnv(env = globalThis.process?.env ?? {}, { fetch, warn, now } = {}) {
  if (!env.AI_PROVIDERS_JSON && !env.AI_PROVIDERS_FILE) return [];
  const build = () => parseProviders(env, { warn }).map((cfg) => createProvider(cfg, { fetch, now }));
  let list;
  if (fetch) list = build();
  else {
    // Keyed by the JSON text plus which key vars are set (not their values), so cooldowns survive between calls.
    const key = `${env.AI_PROVIDERS_JSON ?? ""}|${env.AI_PROVIDERS_FILE ?? ""}|${Object.keys(env).filter((k) => /KEY|TOKEN/.test(k) && env[k]).sort().join(",")}`;
    if (!shared.has(key)) shared.set(key, build());
    list = shared.get(key);
  }
  return [...list].sort((x, y) => x.priority - y.priority);
}
