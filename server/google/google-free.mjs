// Google AI Studio free tier (Gemini API), "auto/best" model choice with fast failover.
// Key: GEMINI_API_KEY (or GOOGLE_API_KEY), an AI Studio project on theinfinitumcorp@gmail.com.
// Server side only: never ship the key to a client. Never log or print it.
// The Gemini API does not serve Russia; a geo-block reply cools Google for an hour and the
// caller falls through to its other providers. Nothing here proxies around that.

const BASE = "https://generativelanguage.googleapis.com/v1beta";
const LIST_TTL = 6 * 3600_000;
const GEO_COOLDOWN = 3600_000;
const STATIC_FALLBACK = ["gemini-flash-latest", "gemini-flash-lite-latest"];
const DROP = /embed|tts|image|nano-banana|lyria|omni|transcribe|robotics|computer-use|antigravity|deep-research|customtools|live|audio|imagen|veo|aqa|learnlm/i;
const DAY = 24 * 3600_000;
const ZERO_QUOTA = /limit:\s*0\b|check your plan and billing/i;

/** Removes leading <thought>/<think> blocks (Gemma 4 prefixes its replies with one). */
export function stripThoughts(text) {
  return String(text)
    .replace(/^\s*(?:<(thought|think)>[\s\S]*?<\/(?:thought|think)>\s*)+/i, "")
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .trim();
}

/** Streaming form: feed chunks, get text to emit. Holds back until a leading thought block closes. */
export function createThoughtStripper() {
  let buf = "";
  let state = "start"; // start -> (inside) -> pass
  return function push(chunk, final = false) {
    if (state === "pass") return chunk;
    buf += chunk;
    for (;;) {
      const t = buf.replace(/^\s+/, "");
      const open = /^<(thought|think)>/i.exec(t);
      if (open) {
        const end = t.toLowerCase().indexOf(`</${open[1].toLowerCase()}>`);
        if (end < 0) return final ? ((buf = ""), "") : "";
        buf = t.slice(end + open[0].length + 1).replace(/^\s+/, "");
        continue;
      }
      if (!final && t.length < 9 && "<thought>".startsWith(t.toLowerCase()) && t) return "";
      state = "pass";
      const out = buf;
      buf = "";
      return out;
    }
  };
}

export class GoogleUnavailable extends Error {}

function version(id) {
  const m = /(?:gemini|gemma)-(\d+(?:\.\d+)?)/.exec(id);
  return m ? parseFloat(m[1]) : 0;
}
const isPreview = (id) => /preview|exp/i.test(id);
const size = (id) => {
  const m = /(\d+(?:\.\d+)?)b\b/i.exec(id);
  return m ? parseFloat(m[1]) : 0;
};

function family(id) {
  if (/^gemma/.test(id)) return "gemma";
  if (!/^gemini/.test(id)) return null;
  if (/^gemini-4-/.test(id)) return "g4";
  if (/flash-lite/.test(id)) return "lite";
  if (/flash/.test(id)) return "flash";
  if (/pro/.test(id)) return "pro";
  return null;
}

/** Ranked model ids per tier from a models.list payload ({ models: [...] }) or an array of ids. */
export function rankModels(list) {
  const entries = (Array.isArray(list) ? list : list?.models || []).map((m) =>
    typeof m === "string" ? { id: m, ok: true } : { id: String(m.name || "").replace(/^models\//, ""), ok: (m.supportedGenerationMethods || []).includes("generateContent") },
  );
  const groups = { g4: [], pro: [], flash: [], lite: [], gemma: [] };
  for (const { id, ok } of entries) {
    if (!ok || !id || DROP.test(id)) continue;
    const f = family(id);
    if (f) groups[f].push(id);
  }
  const order = (a, b) =>
    version(b) - version(a) ||
    size(b) - size(a) ||
    Number(isPreview(a)) - Number(isPreview(b)) ||
    Number(/latest/.test(a)) - Number(/latest/.test(b)) ||
    a.length - b.length ||
    a.localeCompare(b);
  for (const g of Object.values(groups)) g.sort(order);
  const uniq = (ids) => [...new Set(ids)];
  const g31 = groups.gemma.filter((id) => /^gemma-4-31b/.test(id));
  const g26 = groups.gemma.filter((id) => /^gemma-4-26b/.test(id));
  const gRest = groups.gemma.filter((id) => !g31.includes(id) && !g26.includes(id));
  const liteLatest = groups.lite.filter((id) => id === "gemini-flash-lite-latest");
  const lite = [...groups.lite.filter((id) => !liteLatest.includes(id)), ...liteLatest];
  return {
    smart: uniq([...groups.g4, ...groups.flash, ...groups.pro, ...g31, ...lite, ...g26, ...gRest]),
    fast: uniq([...lite, ...g26, ...g31, ...groups.flash, ...gRest]),
  };
}

/** A Google free-tier client. `now` and `fetch` are injectable for tests. */
export function createGoogleFree({ apiKey, env = {}, fetch: fetchImpl, now = () => Date.now(), timeoutMs = 20_000 } = {}) {
  if (!apiKey) throw new Error("A Gemini API key is required.");
  const doFetch = fetchImpl ?? ((...a) => globalThis.fetch(...a));
  const cool = new Map(); // model id or "*" -> until
  let cached = null; // { at, ttl, ranked }

  const coolDown = (key, ms) => cool.set(key, now() + ms);
  const cooling = (key) => (cool.get(key) ?? 0) > now();

  async function ranked() {
    if (cached && now() - cached.at < cached.ttl) return cached.ranked;
    let result;
    let ttl = LIST_TTL;
    try {
      const res = await doFetch(`${BASE}/models?pageSize=200`, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      result = rankModels(await res.json());
      if (!result.smart.length && !result.fast.length) throw new Error("no models");
    } catch {
      ttl = 300_000;
      let fallback = STATIC_FALLBACK;
      try {
        const parsed = JSON.parse(env.GEMINI_MODELS_JSON || "null");
        if (Array.isArray(parsed) && parsed.length) fallback = parsed.map(String);
      } catch { /* keep the static list */ }
      result = { smart: fallback, fast: fallback };
    }
    cached = { at: now(), ttl, ranked: result };
    return result;
  }

  async function candidates(tier) {
    const pin = tier === "fast" ? env.GEMINI_FAST_MODEL : env.GEMINI_SMART_MODEL;
    const list = await ranked();
    return [...new Set([...(pin ? [pin] : []), ...list[tier === "fast" ? "fast" : "smart"]])];
  }

  /** One chat completion; tries ranked models in turn. Throws GoogleUnavailable when none answers. */
  async function chat(messages, { tier = "smart", maxTokens, temperature, signal } = {}) {
    if (cooling("*")) throw new GoogleUnavailable("Google is cooling down.");
    const errors = [];
    let tried = 0;
    for (const model of await candidates(tier)) {
      if (cooling(model)) continue;
      if (tried++ >= 5) break;
      let res;
      try {
        res = await doFetch(`${BASE}/openai/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, messages, ...(maxTokens ? { max_tokens: maxTokens } : {}), ...(temperature != null ? { temperature } : {}), stream: false }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        });
      } catch {
        if (signal?.aborted) throw new GoogleUnavailable("aborted");
        coolDown(model, 30_000);
        errors.push(`${model}: network`);
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (/location is not supported/i.test(text)) {
          coolDown("*", GEO_COOLDOWN);
          throw new GoogleUnavailable("Gemini is not available from this location.");
        }
        const retry = Number(res.headers?.get?.("retry-after"));
        const wait =
          res.status === 429 && ZERO_QUOTA.test(text) ? DAY // no free quota for this model at all
          : res.status === 404 ? 600_000
          : res.status === 429 ? Math.max(30_000, (retry || 0) * 1000)
          : retry ? retry * 1000 : 60_000; // 503 "high demand": about a minute
        coolDown(model, wait);
        errors.push(`${model}: HTTP ${res.status}`);
        continue;
      }
      const body = await res.json().catch(() => null);
      const c = body?.choices?.[0]?.message?.content;
      const out = stripThoughts(typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "");
      if (out) return out;
      errors.push(`${model}: empty`);
    }
    throw new GoogleUnavailable(errors.join("; ") || "no Google model available");
  }

  return { chat, candidates };
}

const shared = new Map();

/** The shared client for this environment's key; null when no key is set (provider absent). */
export function googleFromEnv(env = globalThis.process?.env ?? {}, { fetch } = {}) {
  const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
  if (!apiKey) return null;
  if (fetch) return createGoogleFree({ apiKey, env, fetch });
  if (!shared.has(apiKey)) shared.set(apiKey, createGoogleFree({ apiKey, env }));
  return shared.get(apiKey);
}
