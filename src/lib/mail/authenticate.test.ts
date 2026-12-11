import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { promises as dns } from "node:dns";
import { test } from "node:test";
import { authenticate, dkimSign, type DNSResolver } from "mailauth";
import { authenticateInbound, emptyResolver, parseTrustedAuthResults, resolverFrom, resolverFromEnv } from "./authenticate.ts";

const dnsAny = dns as typeof dns & { resolveTxt?: (host: string) => Promise<string[][]> };

function fixtureResolver(records: Record<string, string>): DNSResolver {
  return async (domain, rrtype) => {
    const hit = records[`${rrtype} ${domain}`.toLowerCase()];
    return hit ? [[hit]] : [];
  };
}

async function signed(body: string, policy: string) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const p = Buffer.from(publicKey.export({ type: "spki", format: "der" })).toString("base64");
  const raw = [
    "From: Ada <ada@example.test>",
    "To: Bob <bob@cumuluscloud.app>",
    "Subject: Hello",
    "Date: Sat, 07 Nov 2026 12:00:00 +0000",
    "Message-ID: <m1@example.test>",
    "",
    body,
    "",
  ].join("\r\n");
  const signedMessage = await dkimSign(raw, {
    signatureData: [{ signingDomain: "example.test", selector: "mail", privateKey: pem }],
  });
  const resolver = fixtureResolver({
    "txt mail._domainkey.example.test": `v=DKIM1; k=rsa; p=${p}`,
    "txt example.test": "v=spf1 ip4:203.0.113.10 -all",
    "txt _dmarc.example.test": `v=DMARC1; p=${policy}; adkim=r; aspf=r`,
  });
  return { raw: signedMessage.signatures + raw, unsigned: raw, resolver };
}

test("mailauth stores a passing result and does not query live DNS", async () => {
  const { raw, resolver } = await signed("Hello Bob", "none");
  let live = 0;
  const original = dnsAny.resolveTxt;
  dnsAny.resolveTxt = async () => {
    live += 1;
    return [];
  };
  try {
    const auth = await authenticateInbound(raw, { sender: "ada@example.test", ip: "203.0.113.10", helo: "mail.example.test" }, resolver);
    assert.equal(auth.spf, "pass");
    assert.equal(auth.dkim, "pass");
    assert.equal(auth.dmarc, "pass");
    assert.equal(auth.disposition, "deliver");
    assert.equal(live, 0);
    assert.equal(resolverFromEnv({}), emptyResolver);
    assert.equal(resolverFromEnv({ MAIL_AUTH_DNS: "live" }) === emptyResolver, false);
    const direct = await authenticate(raw, {
      sender: "ada@example.test",
      ip: "203.0.113.10",
      helo: "mail.example.test",
      resolver,
      disableArc: true,
      disableBimi: true,
    });
    assert.equal(direct.dmarc && direct.dmarc.status.result, "pass");
  } finally {
    if (original) dnsAny.resolveTxt = original;
  }
});

test("a DMARC quarantine or reject failure stays out of the inbox", async () => {
  const quarantined = await signed("nope", "quarantine");
  const held = await authenticateInbound(
    quarantined.unsigned,
    { sender: "ada@example.test", ip: "198.51.100.20", helo: "bad.example" },
    quarantined.resolver,
  );
  assert.equal(held.dmarc, "fail");
  assert.equal(held.policy, "quarantine");
  assert.equal(held.disposition, "quarantine");

  const rejected = await signed("nope", "reject");
  const dropped = await authenticateInbound(
    rejected.unsigned,
    { sender: "ada@example.test", ip: "198.51.100.20", helo: "bad.example" },
    rejected.resolver,
  );
  assert.equal(dropped.policy, "reject");
  assert.equal(dropped.disposition, "quarantine");

  const monitor = await signed("nope", "none");
  const delivered = await authenticateInbound(
    monitor.unsigned,
    { sender: "ada@example.test", ip: "198.51.100.20", helo: "bad.example" },
    monitor.resolver,
  );
  assert.equal(delivered.policy, "none");
  assert.equal(delivered.disposition, "deliver");
});

test("live-shaped DNS answers reach mailauth unchanged, so an SPF mx mechanism can pass", async () => {
  // What dns.promises.resolve returns: TXT as chunks, MX as objects, A as address strings.
  const answers: Record<string, unknown> = {
    "TXT example.test": [["v=spf1 mx -all"]],
    "MX example.test": [{ exchange: "mx.example.test", priority: 10 }],
    "A mx.example.test": ["203.0.113.25"],
  };
  const queried: string[] = [];
  const resolver = resolverFrom(async (name, rrtype) => {
    queried.push(`${rrtype} ${name}`);
    const hit = answers[`${rrtype} ${name}`];
    if (hit) return hit;
    throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
  });
  const raw = ["From: Ada <ada@example.test>", "To: bob@cumuluscloud.app", "Subject: Hi", "", "hello", ""].join("\r\n");
  const result = await authenticateInbound(raw, { sender: "ada@example.test", ip: "203.0.113.25", helo: "mx.example.test" }, resolver);
  assert.equal(result.spf, "pass");
  assert.ok(queried.includes("MX example.test"));
});

test("Cloudflare's Authentication-Results: only the first header, only from mx.cloudflare.net", () => {
  assert.deepEqual(parseTrustedAuthResults("mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass"), { spf: "pass", dkim: "pass", dmarc: "pass" });
  assert.deepEqual(
    parseTrustedAuthResults(
      "mx.cloudflare.net;\r\n dkim=pass header.d=example.test header.s=mail header.b=AbC;\r\n" +
        " spf=softfail (mx.cloudflare.net: domain of x@example.test does not designate 198.51.100.20; spf=pass) smtp.mailfrom=x@example.test;\r\n" +
        ' dmarc=fail reason="SPF not aligned" header.from=example.test',
    ),
    { spf: "softfail", dkim: "pass", dmarc: "fail" },
  );
  // Several DKIM results: any pass is a pass, as with mailauth's.
  assert.equal(parseTrustedAuthResults("mx.cloudflare.net; dkim=fail header.d=a.test; dkim=pass header.d=b.test; spf=none")?.dkim, "pass");
  // A sender's own header, joined after Cloudflare's by Headers.get, is never read.
  assert.deepEqual(
    parseTrustedAuthResults("mx.cloudflare.net; spf=fail smtp.mailfrom=x@evil.test; dmarc=fail, mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass"),
    { spf: "fail", dkim: "none", dmarc: "fail" },
  );
  // Not Cloudflare's (first), missing, or with no results: the caller evaluates the message itself.
  assert.equal(parseTrustedAuthResults("evil.test; spf=pass; dkim=pass; dmarc=pass, mx.cloudflare.net; spf=fail"), null);
  assert.equal(parseTrustedAuthResults("mx.cloudflare.net.evil.test; spf=pass"), null);
  assert.equal(parseTrustedAuthResults(null), null);
  assert.equal(parseTrustedAuthResults(""), null);
  assert.equal(parseTrustedAuthResults("mx.cloudflare.net; none"), null);
  assert.equal(parseTrustedAuthResults("mx.cloudflare.net; spf=bogus"), null);
});

test("Authentication-Results comments nest, and stripping them is linear in the header", () => {
  assert.deepEqual(
    parseTrustedAuthResults("mx.cloudflare.net; spf=pass (outer (inner; dmarc=fail) still comment; dkim=fail) smtp.mailfrom=a@b.test; dkim=pass"),
    { spf: "pass", dkim: "pass", dmarc: "none" },
  );
  // A comment that never closes hides the rest of the header rather than exposing its contents.
  assert.deepEqual(parseTrustedAuthResults("mx.cloudflare.net; spf=fail (never closed; dmarc=pass"), { spf: "fail", dkim: "none", dmarc: "none" });
  const started = performance.now();
  const nested = `mx.cloudflare.net; spf=pass, evil.test; x=${"(".repeat(100_000)}${")".repeat(100_000)}`;
  assert.equal(parseTrustedAuthResults(nested)?.spf, "pass");
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
});

test("with Cloudflare's results, SPF and DMARC are Cloudflare's; the published DMARC policy still applies", async () => {
  // Unsigned and from a placeholder IP: on its own mailauth would fail SPF and DMARC here.
  const monitor = await signed("hello", "reject");
  const placeholder = { sender: "ada@example.test", ip: "192.0.2.10", helo: "inbound.example.test" };
  const own = await authenticateInbound(monitor.unsigned, placeholder, monitor.resolver);
  assert.equal(own.dmarc, "fail");
  assert.equal(own.disposition, "quarantine");
  const trusted = await authenticateInbound(
    monitor.unsigned,
    placeholder,
    monitor.resolver,
    parseTrustedAuthResults("mx.cloudflare.net; spf=pass smtp.mailfrom=ada@example.test; dkim=none; dmarc=pass header.from=example.test"),
  );
  assert.equal(trusted.spf, "pass");
  assert.equal(trusted.dmarc, "pass");
  assert.equal(trusted.policy, "reject");
  assert.equal(trusted.disposition, "deliver");
  // Cloudflare's DMARC fail under a reject policy stays out of the inbox.
  const failing = await authenticateInbound(
    monitor.unsigned,
    placeholder,
    monitor.resolver,
    parseTrustedAuthResults("mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail"),
  );
  assert.equal(failing.disposition, "quarantine");
});
