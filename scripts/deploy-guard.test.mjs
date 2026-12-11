import assert from "node:assert/strict";
import { test } from "node:test";
import { DeployGuardError, guardConfig } from "./deploy-guard.mjs";
import { readWorkerConfig } from "./nitro-preset.mjs";

const HD = "0123456789abcdef0123456789abcdef";

test("the committed inbound config names the dedicated Mail Hyperdrive", () => {
  const config = readWorkerConfig("workers/email/wrangler.jsonc");
  const out = guardConfig("inbound", config);
  assert.equal(out.name, "cumulus-mail-inbound");
  assert.equal(out.hyperdrive[0].id, "d07a82ac7fcc42ac84dc6469140ef551");
  // A passed id does not replace the committed dedicated-database id.
  const ignored = guardConfig("inbound", config, { hyperdriveId: HD });
  assert.equal(ignored.hyperdrive[0].id, "d07a82ac7fcc42ac84dc6469140ef551");
  assert.equal(config.hyperdrive[0].id, "d07a82ac7fcc42ac84dc6469140ef551");
});

test("a placeholder Hyperdrive id is replaced only by a 32-character hex id", () => {
  const config = {
    name: "cumulus-mail-inbound",
    workers_dev: false,
    hyperdrive: [{ binding: "HYPERDRIVE", id: "REPLACE_WITH_HYPERDRIVE_ID" }],
  };
  assert.throws(() => guardConfig("inbound", config), /placeholder/);
  assert.throws(() => guardConfig("inbound", config, { hyperdriveId: "not-an-id" }), /32-character/);
  const out = guardConfig("inbound", config, { hyperdriveId: HD });
  assert.equal(out.hyperdrive[0].id, HD);
  assert.equal(config.hyperdrive[0].id, "REPLACE_WITH_HYPERDRIVE_ID");
});

test("never the page worker cumulus-mail, and the name must match the target", () => {
  const base = { name: "cumulus-mail", workers_dev: false, hyperdrive: [{ binding: "HYPERDRIVE", id: HD }] };
  assert.throws(() => guardConfig("inbound", base), /refusing to deploy over the page worker/);
  assert.throws(() => guardConfig("api", { ...base, name: "cumulus-mail-inbound", workers_dev: true }), /expected "cumulus-mail-api"/);
  assert.throws(() => guardConfig("pages", base), DeployGuardError);
});

test("no routes, custom domains, Email Routing, send_email or R2, at the top level or in env overrides", () => {
  const ok = { name: "cumulus-mail-api", workers_dev: true, hyperdrive: [{ binding: "HYPERDRIVE", id: HD }] };
  assert.doesNotThrow(() => guardConfig("api", ok));
  for (const [key, value] of [
    ["routes", [{ pattern: "mail.cumuluscloud.app/*" }]],
    ["route", "mail.cumuluscloud.app/*"],
    ["custom_domains", ["mail.cumuluscloud.app"]],
    ["addresses", ["*@cumuluscloud.app"]],
    ["send_email", [{ name: "SEND" }]],
    ["r2_buckets", [{ binding: "R2" }]],
  ]) {
    assert.throws(() => guardConfig("api", { ...ok, [key]: value }), new RegExp(`"${key}" is not allowed`));
    assert.throws(() => guardConfig("api", { ...ok, env: { production: { [key]: value } } }), /env overrides/);
  }
});

test("the inbound worker stays off workers.dev and the API worker stays on it", () => {
  const inbound = { name: "cumulus-mail-inbound", workers_dev: true, hyperdrive: [{ binding: "HYPERDRIVE", id: HD }] };
  assert.throws(() => guardConfig("inbound", inbound), /workers_dev must be false/);
  assert.throws(() => guardConfig("api", { ...inbound, name: "cumulus-mail-api", workers_dev: false }), /workers_dev must be true/);
});

test("deploy workflows run only by hand, in a reviewed environment, through the guard", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { projectRoot } = await import("./nitro-preset.mjs");
  const dir = join(projectRoot(), ".github/workflows");
  const deploys = readdirSync(dir).filter((file) => file.startsWith("deploy-"));
  assert.ok(deploys.includes("deploy-cloudflare.yml"));
  for (const file of deploys) {
    const text = readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n");
    const on = text.slice(text.indexOf("\non:"), text.indexOf("\n", text.indexOf("\non:") + 5) + 200);
    assert.match(text, /\non:\n {2}workflow_dispatch:/, `${file} must be manual`);
    assert.equal(/\n {2}(push|pull_request|pull_request_target|schedule|workflow_run):/.test(on), false, `${file} must not run on push`);
    assert.match(text, /\n {4}environment: production-(us|ru)\n/, `${file} must use a reviewed environment`);
    assert.match(text, /if: github\.ref == 'refs\/heads\/main'/, `${file} deploys main only`);
  }
  const cloudflare = readFileSync(join(dir, "deploy-cloudflare.yml"), "utf8");
  assert.match(cloudflare, /node scripts\/deploy-guard\.mjs inbound/);
  assert.match(cloudflare, /node scripts\/deploy-guard\.mjs api/);
  assert.equal(/deploy --config wrangler\.jsonc|wrangler(@[\d.]+)? deploy\s*$/m.test(cloudflare), false, "deploy only the guarded copy");
  assert.equal(/email routing|catch-all/i.test(cloudflare.replace(/^#.*$/gm, "")), false);
});

test("the guarded API config keeps Nitro's module rules, so every chunk is uploaded", async () => {
  const { parseJsonc } = await import("./nitro-preset.mjs");
  // As Nitro writes .output/server/wrangler.json: no_bundle with ESModule globs for the chunks.
  const written = JSON.stringify({
    name: "cumulus-mail-api",
    main: "index.mjs",
    workers_dev: true,
    no_bundle: true,
    hyperdrive: [{ binding: "HYPERDRIVE", id: "REPLACE_WITH_HYPERDRIVE_ID" }],
    rules: [{ type: "ESModule", globs: ["**/*.mjs", "**/*.js"] }],
  }, null, 2);
  const guarded = guardConfig("api", parseJsonc(written), { hyperdriveId: "0".repeat(32) });
  assert.deepEqual(guarded.rules, [{ type: "ESModule", globs: ["**/*.mjs", "**/*.js"] }]);
});

test("both workers keep dashboard variables across deploys, and none of the day-of switches is pinned in config", () => {
  for (const file of ["workers/api/wrangler.jsonc", "workers/email/wrangler.jsonc"]) {
    const config = readWorkerConfig(file);
    assert.equal(config.keep_vars, true, file);
    // A var in the config overwrites the dashboard on every deploy, so these must stay out of it.
    for (const name of ["MAIL_AUTH_DNS", "MAIL_MAINTENANCE", "MAIL_CSP", "MAIL_SMTP_HOST"]) {
      assert.equal(Object.hasOwn(config.vars ?? {}, name), false, `${file}: ${name}`);
    }
  }
});

test("the US deploy stops on missing Cloudflare secrets before its four-minute checks", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { projectRoot } = await import("./nitro-preset.mjs");
  const text = readFileSync(join(projectRoot(), ".github/workflows/deploy-cloudflare.yml"), "utf8");
  const secrets = text.indexOf("- name: Cloudflare secrets are set");
  const checks = text.indexOf("- name: Checks before deploying");
  assert.ok(secrets > 0 && checks > secrets, "the secrets check must come before the checks");
  const step = text.slice(secrets, text.indexOf("- name:", secrets + 10));
  assert.match(step, /test -n "\$CLOUDFLARE_API_TOKEN"/);
  assert.match(step, /test -n "\$CLOUDFLARE_ACCOUNT_ID"/);
  assert.doesNotMatch(step, /\$\{\{\s*secrets\./, "the step reads the job env, never a secret inline");
});
