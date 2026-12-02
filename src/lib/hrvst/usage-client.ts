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
import { HRVST_APP_ID, appOpenEvent, usagePlatform, validEventName, type UsagePlatform } from "./config.ts";

type TokenAnswer = { app: string; endpoint: string; token: string; expiresAt: string | null; owner?: string | null };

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
  /** Removes events the collector kept on this device from an earlier page (it restores them at init). */
  forgetStored?: () => void;
};

export function createUsageClient(deps: UsageClientDeps) {
  let token: string | null = null;
  /** Cumulus ID of the signed-in person: the collector keeps unsent events on the device only under it. */
  let owner: string | null = null;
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
      owner = answer ? (typeof answer.owner === "string" && answer.owner ? answer.owner : owner) : null;
      // A new token makes the collector create its record; no token (signed out) makes it drop what waits
      // on this device, so nothing goes out later under the next person's sign-in.
      if (changed) deps.onTokenChange();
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
        owner = typeof answer.owner === "string" && answer.owner ? answer.owner : null;
        const collector = await deps.loadCollector();
        usage = collector.init({ app: answer.app, endpoint: answer.endpoint, token: () => token, owner: () => owner });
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

  /** Sign-out: forget the token and everything waiting, here and in the collector's on-device store. */
  function clear() {
    token = null;
    owner = null;
    pending.length = 0;
    usage?.clear();
    deps.forgetStored?.();
  }

  return { start, track, clear, currentToken: () => token, pendingCount: () => pending.length };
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
      forgetStored: () => {
        try {
          window.localStorage.removeItem(HRVST_QUEUE_KEY);
        } catch {
          // storage blocked: the collector kept nothing there either
        }
      },
    });
  }
  return client;
}

/**
 * Where the official collector keeps unsent events between launches (`hrvst-usage:q:<app>` in
 * hrvst-usage.js). hrvst-usage.test.ts checks this against the real collector.
 */
export const HRVST_QUEUE_KEY = `hrvst-usage:q:${HRVST_APP_ID}`;

/**
 * Sign-out (src/lib/auth/client.ts): nothing this person did waits on the device to be sent later under
 * someone else's sign-in. Safe to call when HRVST is off or never started.
 */
export function clearHrvstUsage(): void {
  if (typeof window === "undefined") return;
  browserClient().clear();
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
