/**
 * Where this copy sends HRVST usage (src/lib/hrvst/hrvst-usage.js, the official collector, copied
 * byte-for-byte from Infinitum HRVST `src/collector/hrvst-usage.js`; see hrvst-usage.test.ts).
 *
 * `HRVST_USAGE_URL` is the HRVST server's usage base, for example `https://<hrvst host>/v1/usage`.
 * `HRVST_USAGE_URL_RU` is used by the Russia copy (ru.* hosts) when set, so it can point at a host that
 * loads in Russia; without it the Russia copy uses `HRVST_USAGE_URL`. No host is built in: unset means
 * nothing is sent and the CSP gains nothing. The same value feeds the CSP's connect-src (src/start.ts)
 * and the endpoint the browser is told about (/api/hrvst/token), so the two cannot disagree.
 *
 * Pure: no environment or request access here beyond the arguments.
 */
import type { Region } from "../region.ts";

/** The product's id at HRVST (HRVST `src/usage.ts` APP_ID: lower case, digits, dashes). */
export const HRVST_APP_ID = "cumulus-mail";

export type HrvstUsageTarget = { endpoint: string; origin: string };

type HrvstEnv = { HRVST_USAGE_URL?: string; HRVST_USAGE_URL_RU?: string };

/** https only, except plain http to this machine for local development. No credentials, query or hash. */
export function parseUsageUrl(value: string | undefined): HrvstUsageTarget | null {
  const raw = value?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const path = url.pathname.replace(/\/+$/, "");
  return { endpoint: `${url.origin}${path}`, origin: url.origin };
}

export function hrvstUsageTarget(region: Region, env: HrvstEnv = process.env): HrvstUsageTarget | null {
  if (region === "ru") {
    const ru = parseUsageUrl(env.HRVST_USAGE_URL_RU);
    if (ru) return ru;
  }
  return parseUsageUrl(env.HRVST_USAGE_URL);
}

const EVENT = /^[a-z][a-z0-9_.:-]{0,63}$/;

/**
 * The events this product records, and the only property values it attaches. Kept to action names and
 * the app section: never message content, subjects, addresses, file names or search text. The collector
 * and the HRVST server filter again; this list is what Cumulus itself promises.
 */
export const USAGE_VIEWS: ReadonlySet<string> = new Set(["mail", "calendar", "contacts", "tasks", "drive", "docs", "sheets", "meet"]);

/** Event names for actions (not UI text). */
export const MAIL_SENT_EVENT = "mail.send";
export const MAIL_SCHEDULED_EVENT = "mail.schedule";

export type UsageEvent = { name: string; props?: Record<string, string | number | boolean> };

/**
 * A view change as HRVST's catalog event `screen.view` (HRVST src/harvest-catalog.ts: `route` required,
 * no ids or queries), so it lands in HRVST's navigation and paths reports. Null for an unknown view id.
 */
export function viewEvent(view: string): UsageEvent | null {
  return USAGE_VIEWS.has(view) ? { name: "screen.view", props: { route: `/${view}` } } : null;
}

export type UsagePlatform = "web" | "android" | "ios";

/**
 * Where this page runs: the Capacitor shells (apps/capacitor) load the site with the native bridge, which
 * answers getPlatform(); anything else is the web app. Never a device model or browser string.
 */
export function usagePlatform(capacitor: unknown): UsagePlatform {
  const get = (capacitor as { getPlatform?: () => unknown } | null | undefined)?.getPlatform;
  const p = typeof get === "function" ? get.call(capacitor) : null;
  return p === "android" || p === "ios" ? p : "web";
}

/** HRVST's catalog event `app.open`, sent once per page load while signed in. */
export function appOpenEvent(platform: UsagePlatform): UsageEvent {
  return { name: "app.open", props: { platform } };
}

export function validEventName(name: string): boolean {
  return EVENT.test(name);
}
