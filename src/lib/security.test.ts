/**
 * The security pass on auth, sessions and the public endpoints: one test per finding.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { authRateLimit, deployedTrustedOrigins } from "./auth/auth-settings.ts";
import { csrfRefusal } from "./csrf.ts";
import { ACTION_LIMITS, actionRefusal, RateLimitedError, resetActionLimits, takeAction } from "./rate-limit.ts";

const root = join(import.meta.dirname, "..", "..");
const headers = (h: Record<string, string>) => new Headers(h);

// --- CSRF ----------------------------------------------------------------------------------------

test("CSRF: a state-changing request the browser marks cross-site or same-site is refused", () => {
  const post = (h: Record<string, string>, path = "/_serverFn/abc") => csrfRefusal({ method: "POST", path, headers: headers(h) });
  assert.equal(post({ "sec-fetch-site": "same-origin" }), null);
  assert.equal(post({ "sec-fetch-site": "none" }), null, "the user's own navigation");
  assert.match(post({ "sec-fetch-site": "cross-site" }) ?? "", /cross-site/);
  assert.match(post({ "sec-fetch-site": "same-site" }) ?? "", /same-site/, "a sibling subdomain is another origin");
  // No Sec-Fetch-Site (older browsers): Origin must be this host.
  assert.equal(post({ origin: "https://mail.cumuluscloud.app", host: "mail.cumuluscloud.app" }), null);
  assert.equal(post({ origin: "https://mail.cumuluscloud.app", host: "internal:8080", "x-forwarded-host": "mail.cumuluscloud.app" }), null);
  assert.equal(post({ origin: "https://evil.example", host: "mail.cumuluscloud.app" }), "cross-origin");
  assert.equal(post({ origin: "null", host: "mail.cumuluscloud.app" }), "opaque origin", "sandboxed or file:// pages");
  // Not a browser (Stripe webhook, IMAP bridge, cron): authenticated by signature or bearer token.
  assert.equal(post({}, "/api/billing/webhook"), null);
});

test("CSRF: reads are never refused, and Better Auth's own routes keep their own origin check", () => {
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    assert.equal(csrfRefusal({ method, path: "/", headers: headers({ "sec-fetch-site": "cross-site" }) }), null);
  }
  assert.equal(csrfRefusal({ method: "POST", path: "/api/auth/sign-out", headers: headers({ "sec-fetch-site": "cross-site" }) }), null);
});

test("CSRF: the middleware is installed ahead of every request handler", () => {
  const start = readFileSync(join(root, "src/start.ts"), "utf8");
  // Other middleware may sit in the list too (e.g. TanStack's serverFnCsrfMiddleware, #129); this one
  // must be in it, ahead of the CSP middleware.
  const list = start.match(/requestMiddleware: \[([^\]]*)\]/)?.[1].split(",").map((name) => name.trim()) ?? [];
  assert.ok(list.includes("csrfMiddleware"), `requestMiddleware: [${list.join(", ")}]`);
  assert.ok(list.indexOf("csrfMiddleware") < list.indexOf("cspMiddleware"));
});

// --- rate limits ---------------------------------------------------------------------------------

beforeEach(() => resetActionLimits());

test("rate limits: export, import, share, domain check, abuse report and unsubscribe are limited per mailbox", () => {
  const [limit, seconds] = ACTION_LIMITS.export;
  for (let i = 0; i < limit; i += 1) takeAction("tenant-a", "export", 0);
  assert.throws(() => takeAction("tenant-a", "export", 1000), (e: unknown) => e instanceof RateLimitedError && e.retryAfterSeconds > 0);
  takeAction("tenant-b", "export", 1000); // another mailbox is unaffected
  takeAction("tenant-a", "import", 1000); // and so is another action
  takeAction("tenant-a", "export", seconds * 1000 + 1); // a new window
});

test("rate limits: every limited action is applied in the session functions that do it", () => {
  const source = readFileSync(join(root, "src/lib/mail/mailbox.server.ts"), "utf8");
  for (const [fn, action] of [
    ["exportMailboxForSession", "export"],
    ["importMailboxForSession", "import"],
    ["issueShareForSession", "share"],
    ["checkDomainForSession", "domainCheck"],
    ["submitAbuseForSession", "abuseReport"],
    ["unsubscribeForSession", "unsubscribe"],
    ["reportSpamForSession", "spamReport"],
    ["accountDeletionForSession", "deletion"],
    ["startCheckoutForSession", "billing"],
    ["openBillingPortalForSession", "billing"],
    ["lookupPgpKeysForSession", "pgpLookup"],
    ["driveUploadForSession", "driveUpload"],
  ]) {
    const body = source.slice(source.indexOf(`export async function ${fn}(`)).split("\nexport ")[0]!;
    assert.match(body, new RegExp(`takeAction\\(tenantId, "${action}"\\)`), fn);
  }
});

test("rate limits: sign-in is limited on a deployed copy even without NODE_ENV (Workers)", () => {
  const deployed = authRateLimit({ BETTER_AUTH_URL: "https://mail.cumuluscloud.app" });
  assert.equal(deployed.enabled, true);
  assert.deepEqual(deployed.customRules["/sign-in/*"], { window: 60, max: 10 });
  assert.equal(authRateLimit({ NODE_ENV: "production" }).enabled, true);
  assert.equal(authRateLimit({}).enabled, false, "local development and tests are not limited");
});

// --- open redirect -------------------------------------------------------------------------------

test("open redirect: a deployed copy trusts only its own origin, not the local development ones", () => {
  const local = ["http://localhost:8080", "http://127.0.0.1:8080"];
  assert.deepEqual(deployedTrustedOrigins("https://mail.cumuluscloud.app/", local), ["https://mail.cumuluscloud.app"]);
  assert.deepEqual(deployedTrustedOrigins("http://localhost:8080", local), ["http://localhost:8080", ...local]);
});

test("open redirect: sign-in refuses a callbackURL off this origin; same-origin paths work", async () => {
  const auth = betterAuth({
    baseURL: "https://mail.cumuluscloud.app",
    secret: "x".repeat(40),
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    trustedOrigins: deployedTrustedOrigins("https://mail.cumuluscloud.app", ["http://localhost:8080"]),
    socialProviders: { github: { clientId: "id", clientSecret: "secret" } },
  });
  const start = (callbackURL: string) =>
    auth.handler(
      new Request("https://mail.cumuluscloud.app/api/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://mail.cumuluscloud.app" },
        body: JSON.stringify({ provider: "github", callbackURL, disableRedirect: true }),
      }),
    );
  assert.equal((await start("/")).status, 200);
  assert.equal((await start("https://mail.cumuluscloud.app/inbox")).status, 200);
  for (const evil of ["https://evil.example/", "//evil.example/x", "http://localhost:8080/", "https://mail.cumuluscloud.app.evil.example/"]) {
    assert.equal((await start(evil)).status, 403, evil);
  }
});

// --- tenant isolation ----------------------------------------------------------------------------

test("isolation: every authenticated server function passes the session's user, never one from the request", () => {
  const api = readFileSync(join(root, "src/lib/mail/api.ts"), "utf8");
  const fns = api.split("export const ").slice(1);
  const authed = fns.filter((f) => f.includes(".middleware([authMiddleware])"));
  assert.ok(authed.length >= 10, "found the authenticated server functions");
  for (const fn of authed) {
    const name = fn.slice(0, fn.indexOf(" "));
    const calls = [...fn.matchAll(/(\w+ForSession)\(([^,)]*)/g)];
    assert.ok(calls.length > 0, `${name} goes through a *ForSession function`);
    for (const [, callee, first] of calls) assert.equal(first.trim(), "context.userId", `${name} -> ${callee}`);
    assert.doesNotMatch(fn, /data\.(userId|tenantId|tenant)\b/, `${name} never takes a user or tenant from the request`);
  }
});

test("isolation: every *ForSession function resolves the mailbox from the session before touching data", () => {
  const source = readFileSync(join(root, "src/lib/mail/mailbox.server.ts"), "utf8");
  const fns = [...source.matchAll(/export async function (\w+ForSession)\(([^)]*)\)/g)];
  assert.ok(fns.length >= 10);
  for (const [, name, params] of fns) {
    assert.doesNotMatch(params, /tenant/i, `${name} takes no tenant parameter`);
    const body = source.slice(source.indexOf(`export async function ${name}(`)).split("\nexport ")[0]!;
    const resolve = body.indexOf("sessionMailbox(contextUserId, bearerToken)");
    assert.ok(resolve > 0, `${name} resolves the session`);
    for (const use of ["database()", "storageFor(", "db.query("]) {
      const at = body.indexOf(use);
      if (at >= 0) assert.ok(at > resolve, `${name}: ${use} only after the session is resolved`);
    }
  }
  // And the resolver refuses a context user that is not the session's.
  // (As a one-line guard, or a block that also records the failure, #125.)
  assert.match(source, /if \(session\.id !== contextUserId\) (?:\{[\s\S]{0,300}?)?throw new TenantAccessError/);
});

// --- every server function needs a session, unless it is public on purpose -------------------------

/** Server functions that are public by design, and why. Anything else must use authMiddleware. */
const PUBLIC_SERVER_FNS = new Map([
  ["openShareLink", "a share link is its own capability; it rejects any tenant from the caller"],
  ["fetchProtectedLink", "a protected link is its own capability, opened with its password"],
  ["burnProtectedLink", "the same protected link, read once"],
  ["getConnectorReadiness", "a boolean: is the connector token configured; no data"],
]);

test("authz: every server function outside the public list requires a session (authMiddleware)", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name)) files.push(path);
    }
  };
  walk(join(root, "src"));
  const found: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/export const (\w+) = createServerFn\([^)]*\)([\s\S]*?)\.handler/g)) {
      const [, name, chain] = match as unknown as [string, string, string];
      found.push(name);
      if (PUBLIC_SERVER_FNS.has(name)) continue;
      assert.match(chain, /\.middleware\(\[authMiddleware\]\)/, `${name} (${file.slice(root.length + 1)}) has no session check`);
    }
  }
  assert.ok(found.length >= 25, `found ${found.length} server functions`);
  assert.ok(found.includes("briefThread"), "the SCALVS brief is one of them, and needs a session");
});

test("rate limits: SCALVS briefs are limited per user", () => {
  const source = readFileSync(join(root, "src/lib/mail/brief.ts"), "utf8");
  assert.match(source, /takeAction\(context\.userId, "brief"\)/);
  const [limit] = ACTION_LIMITS.brief;
  for (let i = 0; i < limit; i += 1) takeAction("brief-user", "brief", 0);
  assert.throws(() => takeAction("brief-user", "brief", 1), RateLimitedError);
});

test("rate limits: @scalvs, @search and @conjure starts are limited per user and answer { error }", () => {
  for (const [file, action] of [
    ["src/lib/mail/scalvs.ts", "scalvs"],
    ["src/lib/mail/web-search.ts", "search"],
    ["src/lib/mail/conjure.ts", "conjure"],
  ] as const) {
    const source = readFileSync(join(root, file), "utf8");
    assert.ok(source.includes(`actionRefusal(context.userId, "${action}")`), file);
    const [limit] = ACTION_LIMITS[action];
    for (let i = 0; i < limit; i += 1) assert.equal(actionRefusal(`${action}-user`, action, 0), null);
    assert.match(actionRefusal(`${action}-user`, action, 1) ?? "", /^Too many .+ Try again in \d+ s\.$/);
    assert.equal(actionRefusal("someone-else", action, 1), null);
  }
  // Following a running forecast is polling, not a new forecast: not counted.
  const conjure = readFileSync(join(root, "src/lib/mail/conjure.ts"), "utf8");
  const follow = conjure.slice(conjure.indexOf("export const followConjure"));
  assert.doesNotMatch(follow, /actionRefusal|takeAction/);
});

test("SCALVS drafts are written for the signed-in person, never a hard-coded name", async () => {
  const source = readFileSync(join(root, "src/lib/mail/brief.ts"), "utf8");
  assert.doesNotMatch(source, /Alex Reid/);
  const { draftSigner } = await import("./mail/brief.ts").catch(() => ({ draftSigner: null }));
  if (draftSigner) {
    assert.equal(draftSigner("  Ada\nLovelace  "), "Ada Lovelace");
    assert.equal(draftSigner(""), "the mailbox owner");
    assert.equal(draftSigner("x".repeat(200)).length, 80);
  }
});

// --- credentials never reach the logs ---------------------------------------------------------------

test("logs: no console call is handed a token, cookie, password or secret value", () => {
  const credential =
    /\b(signedCookie|sessionToken|bearerToken|accessToken|refreshToken|idToken|apiKey|password|secret|authorization|cookieHeader|rawCookie)\b/i;
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "node_modules") walk(path);
      } else if (/\.(ts|tsx|mjs)$/.test(name) && !name.includes(".test.")) {
        const source = readFileSync(path, "utf8");
        for (const match of source.matchAll(/console\.(log|error|warn|info|debug)\(/g)) {
          let end = match.index! + match[0].length;
          for (let depth = 1; depth && end < source.length; end += 1) {
            if (source[end] === "(") depth += 1;
            else if (source[end] === ")") depth -= 1;
          }
          // String literals may name a credential ("token refresh failed"); only the values passed matter.
          const args = source.slice(match.index, end).replace(/`[^`]*`|"[^"\n]*"|'[^'\n]*'/g, '""');
          if (credential.test(args)) found.push(`${path.slice(root.length + 1)}: ${args.replace(/\s+/g, " ").slice(0, 120)}`);
        }
      }
    }
  };
  for (const dir of ["src", "workers", "server"]) walk(join(root, dir));
  assert.deepEqual(found, []);
});

test("rate limits stay cheap with more than 50,000 live windows, and expired ones are still swept", () => {
  resetActionLimits();
  for (let i = 0; i < 60_000; i += 1) takeAction(`tenant-${i}`, "share", 0);
  const started = performance.now();
  for (let i = 0; i < 5_000; i += 1) takeAction(`late-${i}`, "share", 1_000);
  assert.ok(performance.now() - started < 1_000, "5,000 new windows without a full scan each");
  // Well after every window has expired: the next new window sweeps them, and the old counts are gone.
  const later = 2 * 60 * 60 * 1000;
  takeAction("fresh", "share", later);
  for (let i = 0; i < ACTION_LIMITS.share[0]; i += 1) takeAction("tenant-1", "share", later);
  assert.throws(() => takeAction("tenant-1", "share", later), RateLimitedError);
  resetActionLimits();
});
