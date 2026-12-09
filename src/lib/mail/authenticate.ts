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

/**
 * SPF, DKIM and DMARC via mailauth. `resolver` is required so a test cannot
 * fall through to live DNS. A failing DMARC policy of quarantine or reject
 * keeps the message out of the inbox.
 */
export async function authenticateInbound(
  raw: Uint8Array | string,
  envelope: InboundEnvelope,
  resolver: DNSResolver,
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
  const spf = result.spf ? result.spf.status.result : "none";
  const dkimResults = result.dkim?.results ?? [];
  const dkim = dkimResults.some((row) => row.status?.result === "pass")
    ? "pass"
    : dkimResults[0]?.status?.result ?? "none";
  const dmarcRecord = result.dmarc ? result.dmarc : null;
  const dmarc = dmarcRecord ? dmarcRecord.status.result : "none";
  const policy = (dmarcRecord?.policy ?? "none").toLowerCase();
  const failing = dmarc === "fail";
  const disposition = failing && (policy === "quarantine" || policy === "reject") ? "quarantine" : "deliver";
  return { spf, dkim, dmarc, policy, disposition };
}
