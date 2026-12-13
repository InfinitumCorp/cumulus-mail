import type { MailMessage } from "./model.ts";

export type Category = "primary" | "updates" | "promotions" | "social";

export const CATEGORIES: { id: Category; label: string }[] = [
  { id: "primary", label: "Primary" },
  { id: "updates", label: "Updates" },
  { id: "promotions", label: "Promotions" },
  { id: "social", label: "Social" },
];

const SOCIAL_DOMAINS = [
  "facebookmail.com",
  "facebook.com",
  "linkedin.com",
  "x.com",
  "twitter.com",
  "instagram.com",
  "mastodon.social",
  "discord.com",
  "reddit.com",
  "redditmail.com",
  "pinterest.com",
  "tiktok.com",
  "threads.net",
  "bsky.app",
  "meetup.com",
  "slack.com",
];

/** Headers set by bulk-mail and marketing platforms. */
const PROMO_HEADERS = ["x-campaign", "x-campaign-id", "x-mailchimp-campaign", "x-mc-user", "x-sg-eid", "x-mailgun-tag", "x-marketing", "feedback-id"];
const PROMO_WORDS = /\b(sale|% off|\d+% ?off|discount|deal|deals|offer|coupon|promo|limited time|free shipping|black friday|cyber monday|newsletter)\b/i;
const NOTIFY_LOCAL = /^(no-?reply|do-?not-?reply|notifications?|notify|alerts?|updates?|info|news|support|billing|receipts?|account|security|mailer-daemon)([+._-].*)?$/i;

function header(message: MailMessage, name: string): string {
  return message.headers?.[name]?.trim() ?? "";
}

function domainOf(email: string): string {
  return email.split("@")[1]?.trim().toLowerCase() ?? "";
}

function inDomains(domain: string, list: string[]): boolean {
  return list.some((item) => domain === item || domain.endsWith(`.${item}`));
}

/**
 * Sort received mail into Primary / Updates / Promotions / Social from its
 * headers and sender. Mail with no list or bulk signals stays Primary, so a
 * person writing directly is never filed away.
 */
export function categorize(message: MailMessage): Category {
  const sender = message.from.email.toLowerCase();
  const domain = domainOf(sender);
  const listId = header(message, "list-id").toLowerCase();
  const unsubscribe = header(message, "list-unsubscribe");
  const precedence = header(message, "precedence").toLowerCase();
  const autoSubmitted = header(message, "auto-submitted").toLowerCase();
  const bulk = precedence === "bulk" || precedence === "list" || precedence === "junk";
  const listed = Boolean(listId || unsubscribe);

  if (inDomains(domain, SOCIAL_DOMAINS) || SOCIAL_DOMAINS.some((item) => listId.includes(item))) return "social";
  if (Object.keys(message.headers ?? {}).some((name) => name.startsWith("x-linkedin") || name.startsWith("x-facebook"))) {
    return "social";
  }
  const promoHeader = PROMO_HEADERS.some((name) => header(message, name));
  if ((listed || bulk) && (promoHeader || PROMO_WORDS.test(message.subject) || precedence === "junk")) return "promotions";
  if (listed || bulk || (autoSubmitted && autoSubmitted !== "no")) return "updates";
  if (NOTIFY_LOCAL.test(sender.split("@")[0] ?? "")) return "updates";
  return "primary";
}

export type Unsubscribe =
  | { kind: "one-click"; url: string }
  | { kind: "mailto"; address: string; subject: string; body: string }
  | { kind: "link"; url: string };

/** Parse List-Unsubscribe (RFC 2369) and List-Unsubscribe-Post (RFC 8058). Best option first. */
export function unsubscribeOptions(headers: Record<string, string> | undefined): Unsubscribe[] {
  const raw = headers?.["list-unsubscribe"] ?? "";
  const oneClick = /^\s*List-Unsubscribe=One-Click\s*$/i.test(headers?.["list-unsubscribe-post"] ?? "");
  const options: Unsubscribe[] = [];
  for (const match of raw.matchAll(/<([^<>]+)>/g)) {
    const target = (match[1] ?? "").trim();
    if (/^https:\/\//i.test(target)) {
      let url: URL;
      try {
        url = new URL(target);
      } catch {
        continue;
      }
      options.push(oneClick ? { kind: "one-click", url: url.href } : { kind: "link", url: url.href });
    } else if (/^mailto:/i.test(target)) {
      const [addressPart, query = ""] = target.slice("mailto:".length).split("?");
      // The header is the sender's: a malformed escape (`%E0%A4%A`) is skipped, not thrown out of the
      // subscriptions list or the unsubscribe action.
      let address: string;
      try {
        address = decodeURIComponent(addressPart ?? "").trim();
      } catch {
        continue;
      }
      if (!/^[^\s@<>]+@[^\s@<>]+$/.test(address)) continue;
      const params = new URLSearchParams(query);
      options.push({
        kind: "mailto",
        address,
        subject: (params.get("subject") ?? "unsubscribe").replace(/[\r\n]+/g, " ").slice(0, 200),
        body: (params.get("body") ?? "").slice(0, 2000),
      });
    }
  }
  const rank = { "one-click": 0, mailto: 1, link: 2 } as const;
  return options.sort((a, b) => rank[a.kind] - rank[b.kind]);
}

export type Subscription = {
  /** List-Id when present, else the sender address. */
  key: string;
  name: string;
  email: string;
  count: number;
  unread: number;
  lastAt: string;
  /** The newest message, which carries the unsubscribe header the server will use. */
  messageId: string;
  option: Unsubscribe | null;
  category: Category;
};

function listKey(message: MailMessage): string {
  const listId = header(message, "list-id");
  const inner = /<([^<>]+)>/.exec(listId)?.[1] ?? listId;
  return (inner || message.from.email).trim().toLowerCase();
}

/** Group received list mail by list (or sender), newest first. */
export function subscriptions(messages: MailMessage[], meEmail = ""): Subscription[] {
  const mine = meEmail.toLowerCase();
  const groups = new Map<string, Subscription>();
  for (const message of messages) {
    if (message.folder === "sent" || message.folder === "drafts" || message.folder === "trash") continue;
    if (message.from.email.toLowerCase() === mine) continue;
    if (!header(message, "list-unsubscribe") && !header(message, "list-id")) continue;
    const key = listKey(message);
    const current = groups.get(key);
    const option = unsubscribeOptions(message.headers)[0] ?? null;
    if (!current) {
      groups.set(key, {
        key,
        name: message.from.name || message.from.email,
        email: message.from.email,
        count: 1,
        unread: message.unread ? 1 : 0,
        lastAt: message.at,
        messageId: message.id,
        option,
        category: categorize(message),
      });
      continue;
    }
    current.count += 1;
    if (message.unread) current.unread += 1;
    if (message.at > current.lastAt) {
      Object.assign(current, { lastAt: message.at, messageId: message.id, name: message.from.name || current.name, email: message.from.email });
      if (option) current.option = option;
    } else if (!current.option && option) {
      current.option = option;
    }
  }
  return [...groups.values()].sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0));
}

/**
 * Hosts the server may POST a one-click unsubscribe to: public https names only.
 * Blocks IP literals, localhost, single-label and internal names (SSRF guard).
 */
export function safeUnsubscribeUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || host.startsWith("[") || /^[\d.]+$/.test(host)) return null;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain)$/.test(host)) return null;
  return url;
}

/** RFC 8058: POST `List-Unsubscribe=One-Click` as a form body, no cookies, no redirects. */
/** Resolves a host name to its IP addresses. */
export type Resolver = (host: string) => Promise<string[]>;

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

function publicIpv4([a, b, c]: number[]): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false; // this-network, private, loopback, multicast/reserved
  if (a === 100 && b! >= 64 && b! <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, including cloud metadata (169.254.169.254)
  if (a === 172 && b! >= 16 && b! <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF protocol assignments, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  return true;
}

/** Eight hextets, with a trailing dotted IPv4 part folded in and a zone id dropped. */
function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const p = ipv4Parts(v4[1]);
    if (!p) return null;
    s = `${s.slice(0, -v4[1].length)}${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (parts.length === 1 ? head.length !== 8 : missing < 1) return null;
  const raw = [...head, ...(parts.length === 2 ? Array<string>(missing).fill("0") : []), ...tail];
  if (raw.length !== 8 || raw.some((h) => !/^[0-9a-f]{1,4}$/.test(h))) return null;
  return raw.map((h) => Number.parseInt(h, 16));
}

/** True only for globally routable unicast addresses. Anything unparsable counts as not public. */
export function isPublicAddress(ip: string): boolean {
  const v4 = ipv4Parts(ip);
  if (v4) return publicIpv4(v4);
  if (!ip.includes(":")) return false;
  const g = ipv6Groups(ip);
  if (!g) return false;
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  const v4public = (i: number) => publicIpv4([g[i]! >> 8, g[i]! & 255, g[i + 1]! >> 8, g[i + 1]! & 255]);
  // Hex and dotted forms of the same address must agree: ::ffff:7f00:1 is 127.0.0.1.
  if (zeros(5) && g[5] === 0xffff) return v4public(6);
  if (zeros(6)) return false; // ::, ::1, and deprecated IPv4-compatible
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4public(6); // NAT64
  if (g[0] === 0x64 && g[1] === 0xff9b) return false; // local-use NAT64
  if (g[0] === 0x2002) return v4public(1); // 6to4
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return false; // Teredo, documentation
  if (g[0] === 0x100 && zeros(4)) return false; // discard
  if ((g[0]! & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return false; // link-local, site-local
  if ((g[0]! & 0xff00) === 0xff00) return false; // multicast
  return true;
}

/**
 * node:dns lookup, or null on Cloudflare Workers. Workers refuse private and metadata targets
 * themselves, and under nodejs_compat `node:dns/promises` imports but its lookup cannot be relied on
 * (it may throw "not implemented"), which would make every one-click unsubscribe fail as "does not
 * resolve". So on Workers the check is left to the platform and the POST goes through fetch.
 */
export async function systemResolver(host: string, env: Record<string, string | undefined> = process.env): Promise<string[] | null> {
  if (env.CUMULUS_RUNTIME === "cloudflare") return null;
  let dns: typeof import("node:dns/promises");
  try {
    dns = await import("node:dns/promises");
  } catch {
    return null;
  }
  const answers = await dns.lookup(host, { all: true, verbatim: true });
  return answers.map((answer) => answer.address);
}

/**
 * Refuse a host whose name resolves to a private, loopback, link-local or otherwise non-public
 * address. The name checks in `safeUnsubscribeUrl` cannot see this: anyone can point a public-looking
 * name at 169.254.169.254 or 10.0.0.1, and the URL comes from an email anyone can send.
 */
export async function assertPublicHost(host: string, resolve: Resolver | null = null): Promise<string[] | null> {
  let addresses: string[] | null;
  try {
    addresses = resolve ? await resolve(host) : await systemResolver(host);
  } catch {
    throw new Error("That unsubscribe address does not resolve.");
  }
  if (addresses === null) return null;
  if (addresses.length === 0) throw new Error("That unsubscribe address does not resolve.");
  if (!addresses.every(isPublicAddress)) throw new Error("That unsubscribe address points to a private network.");
  return addresses;
}

export type PinnedPost = (url: URL, address: string, body: string, signal: AbortSignal) => Promise<number>;

/**
 * A `lookup` for node:net that answers only with the address already checked, so the connection
 * cannot be rebound to a private address between the check and the request (DNS rebinding).
 */
export function pinnedLookup(address: string) {
  const family = address.includes(":") ? 6 : 4;
  return (
    _host: string,
    options: { all?: boolean } | number | undefined,
    callback: (error: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
  ) => {
    if (typeof options === "object" && options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

/** One-click POST over node:https, connecting to `address` while TLS still checks the URL's host name. */
export async function nodePinnedPost(): Promise<PinnedPost | null> {
  let https: typeof import("node:https");
  try {
    https = await import("node:https");
  } catch {
    return null;
  }
  return (url, address, body, signal) =>
    new Promise<number>((resolve, reject) => {
      const request = https.request(
        url,
        {
          method: "POST",
          lookup: pinnedLookup(address) as never,
          // A dedicated agent, never the global one: with NODE_USE_ENV_PROXY set, the global agent sends the
          // request through HTTPS_PROXY, which resolves the name again and so undoes the pin (DNS rebinding
          // to a private or metadata address). A fresh Agent ignores the environment proxy.
          agent: new https.Agent({ keepAlive: false }),
          headers: { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) },
          signal,
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on("error", reject);
      request.end(body);
    });
}

/**
 * RFC 8058 one-click POST. With no `fetcher` given, on Node the request is pinned to the address
 * that passed `assertPublicHost` (closing the DNS-rebinding window); on Workers, which have no DNS
 * module and refuse private targets themselves, it goes through `fetch`.
 */
export async function oneClickUnsubscribe(
  url: string,
  fetcher: typeof fetch | null = null,
  timeoutMs = 10_000,
  resolve: Resolver | null = null,
  pinned: PinnedPost | null = null,
): Promise<{ ok: boolean; status: number }> {
  const safe = safeUnsubscribeUrl(url);
  if (!safe) throw new Error("That unsubscribe address is not allowed.");
  const addresses = await assertPublicHost(safe.hostname, resolve);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const post = fetcher ? null : (pinned ?? (addresses ? await nodePinnedPost() : null));
    if (post && addresses) {
      // Every address passed the check; try them in turn, as a resolver-driven fetch would (an IPv6
      // answer first on a host without IPv6 must not fail the unsubscribe).
      let lastError: unknown;
      for (const address of addresses) {
        try {
          const status = await post(safe, address, "List-Unsubscribe=One-Click", controller.signal);
          return { ok: status >= 200 && status < 300, status };
        } catch (error) {
          lastError = error;
          if (controller.signal.aborted) break;
        }
      }
      throw lastError;
    }
    fetcher ??= fetch;
    const response = await fetcher(safe.href, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
      redirect: "manual",
      credentials: "omit",
      signal: controller.signal,
    });
    return { ok: response.status >= 200 && response.status < 300, status: response.status };
  } finally {
    clearTimeout(timer);
  }
}
