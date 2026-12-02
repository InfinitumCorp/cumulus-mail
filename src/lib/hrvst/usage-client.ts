/**
 * Starts the official HRVST collector in this tab (README "Usage collection" in Infinitum HRVST): built
 * in, no switch, no UI. The collector itself (hrvst-usage.js) is an unmodified copy; this file only
 * gives it the endpoint and a `token()` from /api/hrvst/token, keeps that token fresh, and passes on the
 * few events Cumulus records (src/lib/hrvst/config.ts).
 *
 * Nothing is sent while HRVST is not configured for this copy or nobody is signed in: the token route
 * answers 204 and the collector is never started. Events recorded before it starts wait here (at most 50).
 */
import type { HrvstUsage, HrvstUsageProps } from "./hrvst-usage";
import { appOpenEvent, usagePlatform, validEventName, type UsagePlatform } from "./config.ts";

type TokenAnswer = { app: string; endpoint: string; token: string; expiresAt: string | null };

const MAX_PENDING = 50;
/** Ask for a fresh token this long before the stored one expires. */
const REFRESH_EARLY_MS = 60_000;
/** With no expiry known, or after a failed request, ask again after this long. */
const RETRY_MS = 5 * 60_000;

export type UsageClientDeps = {
  fetcher: typeof fetch;
  loadCollector: () => Promise<NonNullable<Window["HRVSTUsage"]>>;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  onTokenChange: () => void;
  /** web, or android / ios inside the Capacitor shells. */
  platform?: () => UsagePlatform;
};

export function createUsageClient(deps: UsageClientDeps) {
  let token: string | null = null;
  let usage: HrvstUsage | null = null;
  let starting: Promise<void> | null = null;
  const pending: Array<[string, HrvstUsageProps | undefined]> = [];

  async function readToken(): Promise<TokenAnswer | null> {
    const res = await deps.fetcher("/api/hrvst/token", { credentials: "same-origin", cache: "no-store" });
    if (res.status !== 200) return null;
    const body = (await res.json()) as Partial<TokenAnswer>;
    if (typeof body.token !== "string" || typeof body.endpoint !== "string" || typeof body.app !== "string") return null;
    return body as TokenAnswer;
  }

  function schedule(expiresAt: string | null) {
    const at = expiresAt ? Date.parse(expiresAt) : NaN;
    const wait = Number.isFinite(at) ? Math.max(60_000, at - deps.now() - REFRESH_EARLY_MS) : RETRY_MS;
    deps.setTimer(() => void refresh(), wait);
  }

  async function refresh() {
    try {
      const answer = await readToken();
      const next = answer?.token ?? null;
      const changed = next !== token;
      token = next;
      if (changed && token) deps.onTokenChange();
      schedule(answer?.expiresAt ?? null);
    } catch {
      deps.setTimer(() => void refresh(), RETRY_MS);
    }
  }

  async function start(): Promise<void> {
    if (!starting) {
      starting = (async () => {
        let answer: TokenAnswer | null;
        try {
          answer = await readToken();
        } catch {
          answer = null;
        }
        if (!answer) {
          // Not configured or signed out: stay off. A later sign-in reloads the page, which starts again.
          starting = null;
          return;
        }
        token = answer.token;
        const collector = await deps.loadCollector();
        usage = collector.init({ app: answer.app, endpoint: answer.endpoint, token: () => token });
        schedule(answer.expiresAt);
        const open = appOpenEvent(deps.platform?.() ?? "web");
        usage.track(open.name, open.props);
        for (const [name, props] of pending.splice(0)) usage.track(name, props);
      })();
    }
    return starting;
  }

  function track(name: string, props?: HrvstUsageProps) {
    if (!validEventName(name)) return;
    if (usage) {
      usage.track(name, props);
      return;
    }
    pending.push([name, props]);
    if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING);
  }

  return { start, track, currentToken: () => token, pendingCount: () => pending.length };
}

let client: ReturnType<typeof createUsageClient> | null = null;

function browserClient() {
  if (!client) {
    client = createUsageClient({
      fetcher: (input, init) => fetch(input, init),
      loadCollector: async () => {
        await import("./hrvst-usage.js");
        if (!window.HRVSTUsage) throw new Error("HRVST collector did not load");
        return window.HRVSTUsage;
      },
      now: () => Date.now(),
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      // The collector listens for this to create its collection record with the new token.
      onTokenChange: () => window.dispatchEvent(new CustomEvent("cumulus-id")),
      platform: () => usagePlatform((window as unknown as { Capacitor?: unknown }).Capacitor),
    });
  }
  return client;
}

/** Called once per page load (src/lib/hrvst/hrvst-init.tsx). */
export function startHrvstUsage(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  return browserClient().start();
}

/** Record one action. Names and properties only; never content, addresses or search text. */
export function trackUsage(name: string, props?: HrvstUsageProps): void {
  if (typeof window === "undefined") return;
  browserClient().track(name, props);
}
