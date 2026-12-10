import { authenticate, type DNSResolver } from "mailauth";
import type { MailAuth } from "./model.ts";

export type { DNSResolver };

/** Resolver that answers nothing. Tests use this or a fixture map. It does not query the network. */
export const emptyResolver: DNSResolver = async () => [];

/** A `dns.promises.resolve`-shaped lookup. */
export type DnsResolve = (name: string, rrtype: string) => Promise<unknown>;

/**
 * mailauth calls its resolver exactly like `dns.promises.resolve` (its own default) and reads the
 * answers in that shape: TXT as string chunks, A/AAAA as address strings, MX as
 * `{ exchange, priority }` and PTR as names. Anything reshaped here (MX as text, say) silently
 * makes the SPF `mx` and `ptr` mechanisms never match, so answers are passed through unchanged.
 */
export function resolverFrom(resolve: DnsResolve): DNSResolver {
  return (async (name: string, rrtype: string) => resolve(name, rrtype.toUpperCase())) as DNSResolver;
}

/**
 * Live DNS, only when `MAIL_AUTH_DNS=live`. The default stays on `emptyResolver`
 * so tests and the undeployed worker do not query the network.
 */
export const liveResolver: DNSResolver = resolverFrom(async (name, rrtype) => {
  const dns = await import("node:dns/promises");
  // The per-type calls (each already in dns.resolve's shape) are what Workers' node:dns implements.
  if (rrtype === "TXT") return dns.resolveTxt(name);
  if (rrtype === "MX") return dns.resolveMx(name);
  if (rrtype === "A") return dns.resolve4(name);
  if (rrtype === "AAAA") return dns.resolve6(name);
  if (rrtype === "PTR") return dns.resolvePtr(name);
  if (rrtype === "CNAME") return dns.resolveCname(name);
  return dns.resolve(name, rrtype);
});

export function resolverFromEnv(env: { MAIL_AUTH_DNS?: string } = process.env): DNSResolver {
  return env.MAIL_AUTH_DNS === "live" ? liveResolver : emptyResolver;
}

export type InboundEnvelope = {
  sender: string;
  ip: string;
  helo: string;
};

/** The authserv-id Cloudflare Email Routing stamps on the Authentication-Results header it adds. */
export const CLOUDFLARE_AUTHSERV_ID = "mx.cloudflare.net";

export type TrustedAuthResults = { spf: string; dkim: string; dmarc: string };

const RESULT_WORDS = new Set(["pass", "fail", "softfail", "neutral", "none", "temperror", "permerror", "policy"]);

/**
 * SPF, DKIM and DMARC as Cloudflare Email Routing found them, from the `Authentication-Results`
 * value the Email Worker reads through `message.headers`. Cloudflare prepends its header, so only
 * the first header counts, and only when its authserv-id is `mx.cloudflare.net`; headers a sender
 * supplied (joined after it by `Headers.get` with ", ") are cut off and never read. Null when the
 * value is missing or not Cloudflare's, so the caller falls back to evaluating the message itself.
 */
export function parseTrustedAuthResults(value: string | null | undefined, authservId = CLOUDFLARE_AUTHSERV_ID): TrustedAuthResults | null {
  if (!value) return null;
  // Comments (RFC 8601 CFWS) out first, so "( ... ; spf=pass )" inside one is never read as a result.
  // One pass with a depth count (comments nest): a pass per nesting level was quadratic in a header a
  // sender can append to. Text after a comment that never closes is dropped, so it is never read either.
  const unfolded = value.replace(/\r?\n[ \t]+/g, " ");
  let text = "";
  let depth = 0;
  for (const char of unfolded) {
    if (char === "(") {
      depth += 1;
    } else if (char === ")" && depth > 0) {
      depth -= 1;
      if (depth === 0) text += " ";
    } else if (depth === 0) {
      text += char;
    }
  }
  // A second header joined by Headers.get starts at ", <authserv-id>;" (or ", <authserv-id> <version>;").
  const first = text.split(/,\s*(?=[A-Za-z0-9.-]+(?:\s+\d+)?\s*;)/)[0]!;
  const parts = first.split(";").map((part) => part.trim());
  const id = (parts[0] ?? "").split(/\s+/)[0]!.toLowerCase();
  if (id !== authservId.toLowerCase()) return null;
  const found: Partial<TrustedAuthResults> = {};
  for (const part of parts.slice(1)) {
    const match = /^(spf|dkim|dmarc)\s*=\s*([a-z]+)\b/i.exec(part);
    if (!match) continue;
    const method = match[1]!.toLowerCase() as keyof TrustedAuthResults;
    const result = match[2]!.toLowerCase();
    if (!RESULT_WORDS.has(result)) continue;
    // Several DKIM signatures: any pass is a pass (as authenticateInbound reads mailauth's results).
    if (method === "dkim" && found.dkim && result !== "pass") continue;
    if (method !== "dkim" && found[method]) continue;
    found[method] = result;
  }
  if (!found.spf && !found.dkim && !found.dmarc) return null;
  return { spf: found.spf ?? "none", dkim: found.dkim ?? "none", dmarc: found.dmarc ?? "none" };
}

/**
 * SPF, DKIM and DMARC via mailauth. `resolver` is required so a test cannot
 * fall through to live DNS. A failing DMARC policy of quarantine or reject
 * keeps the message out of the inbox.
 *
 * `trusted` (Cloudflare's own results, parseTrustedAuthResults) replaces mailauth's SPF, DKIM and
 * DMARC verdicts: the Email Worker never learns the connecting IP, so mailauth's SPF (and the DMARC
 * built on it) is evaluated against a placeholder address and cannot pass. mailauth still supplies
 * the sender domain's published DMARC policy.
 */
export async function authenticateInbound(
  raw: Uint8Array | string,
  envelope: InboundEnvelope,
  resolver: DNSResolver,
  trusted: TrustedAuthResults | null = null,
): Promise<MailAuth> {
  const result = await authenticate(Buffer.from(raw), {
    sender: envelope.sender,
    ip: envelope.ip,
    helo: envelope.helo,
    mta: "mail.cumuluscloud.app",
    resolver,
    disableArc: true,
    disableBimi: true,
  });
  const dkimResults = result.dkim?.results ?? [];
  const dmarcRecord = result.dmarc ? result.dmarc : null;
  const spf = trusted ? trusted.spf : result.spf ? result.spf.status.result : "none";
  const dkim = trusted
    ? trusted.dkim
    : dkimResults.some((row) => row.status?.result === "pass")
      ? "pass"
      : dkimResults[0]?.status?.result ?? "none";
  const dmarc = trusted ? trusted.dmarc : dmarcRecord ? dmarcRecord.status.result : "none";
  const policy = (dmarcRecord?.policy ?? "none").toLowerCase();
  const failing = dmarc === "fail";
  const disposition = failing && (policy === "quarantine" || policy === "reject") ? "quarantine" : "deliver";
  return { spf, dkim, dmarc, policy, disposition };
}
