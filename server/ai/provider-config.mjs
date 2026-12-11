// Parses and validates AI_PROVIDERS_JSON / AI_PROVIDERS_FILE. Keys are never read from the JSON:
// each entry names an env var (apiKeyEnv) and the key is looked up there. Never logs a key.

export const KINDS = ["openai", "anthropic", "gemini"];
const SECRET_FIELDS = /^(api[-_]?key|key|token|secret|password|authorization|bearer)$/i;
const SECRET_HEADERS = /authorization|api-key|apikey|token|secret|cookie/i;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const KEYISH = /^(sk-|AIza|gsk_|xai-|pk-|Bearer\s)|^[A-Za-z0-9_-]{32,}$/;

function modelList(v, field) {
  if (v === undefined || v === "auto") return "auto";
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string" && x.trim())) return v.map((x) => x.trim());
  throw new Error(`${field} must be "auto" or a non-empty list of model ids`);
}

/** One entry -> normalised provider config. Throws a short Error (never containing a key) when invalid. */
export function validateEntry(raw, env = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("entry must be an object");
  for (const k of Object.keys(raw)) if (SECRET_FIELDS.test(k)) throw new Error(`"${k}" is not allowed: put the key in an env var and name it with apiKeyEnv`);
  const name = String(raw.name ?? "");
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/i.test(name)) throw new Error("name must be 1-40 letters, digits, . _ -");
  const kind = raw.kind ?? "openai";
  if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  if (raw.enabled === false) return null;
  let baseUrl = raw.baseUrl;
  if (kind !== "gemini" || baseUrl) {
    try {
      const u = new URL(String(baseUrl));
      if (!/^https?:$/.test(u.protocol)) throw new Error();
      if (u.username || u.password) throw new Error("credentials in baseUrl");
      baseUrl = String(baseUrl).replace(/\/+$/, "");
    } catch {
      throw new Error("baseUrl must be an http(s) URL without credentials");
    }
  }
  const apiKeyEnv = raw.apiKeyEnv;
  if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== "string" || !ENV_NAME.test(apiKeyEnv) || KEYISH.test(apiKeyEnv))) {
    throw new Error("apiKeyEnv must be the NAME of an env var (like MISTRAL_API_KEY), not a key");
  }
  const headers = {};
  for (const [h, v] of Object.entries(raw.headers ?? {})) {
    if (SECRET_HEADERS.test(h) || typeof v !== "string" || KEYISH.test(v)) throw new Error(`header "${h}" looks like a credential; use apiKeyEnv`);
    headers[h] = v;
  }
  const priority = raw.priority === undefined ? 50 : Number(raw.priority);
  if (!Number.isFinite(priority)) throw new Error("priority must be a number");
  const apiKey = apiKeyEnv ? env[apiKeyEnv] : undefined;
  if (apiKeyEnv && !apiKey) throw new Error(`env var ${apiKeyEnv} is not set`);
  if (kind !== "openai" && !apiKey) throw new Error(`${kind} needs apiKeyEnv`);
  return { name, kind, baseUrl, apiKey, headers, priority, smart: modelList(raw.smart, "smart"), fast: modelList(raw.fast, "fast") };
}

/** Reads the registry from the environment. Bad entries are skipped with one warning each. */
export function parseProviders(env = globalThis.process?.env ?? {}, { warn = (m) => console.warn(m), readFile } = {}) {
  const sources = [];
  if (env.AI_PROVIDERS_JSON) sources.push(["AI_PROVIDERS_JSON", env.AI_PROVIDERS_JSON]);
  if (env.AI_PROVIDERS_FILE) {
    try {
      const read = readFile ?? globalThis.process?.getBuiltinModule?.("node:fs")?.readFileSync;
      sources.push(["AI_PROVIDERS_FILE", String(read(env.AI_PROVIDERS_FILE, "utf8"))]);
    } catch {
      warn("AI providers: could not read AI_PROVIDERS_FILE; skipped.");
    }
  }
  const out = [];
  const seen = new Set();
  for (const [label, text] of sources) {
    let list;
    try {
      list = JSON.parse(text);
      if (!Array.isArray(list)) throw new Error();
    } catch {
      warn(`AI providers: ${label} is not a JSON array; skipped.`);
      continue;
    }
    list.forEach((raw, i) => {
      try {
        const cfg = validateEntry(raw, env);
        if (!cfg) return;
        if (seen.has(cfg.name.toLowerCase())) throw new Error("duplicate name");
        seen.add(cfg.name.toLowerCase());
        out.push(cfg);
      } catch (err) {
        warn(`AI providers: ${label}[${i}] skipped: ${err.message}`);
      }
    });
  }
  return out;
}
