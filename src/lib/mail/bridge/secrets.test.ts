import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bridgeSecret } from "./secrets.ts";

/** A command any system shell can run. `script` must hold no double quotes, `$` or `%`. */
const node = (script: string) => `"${process.execPath}" -e "${script}"`;

test("a bridge secret comes from its variable, and is empty when nothing is set", () => {
  assert.equal(bridgeSecret({ SECRET: "from the variable" }, "SECRET"), "from the variable");
  assert.equal(bridgeSecret({}, "SECRET"), "");
  assert.equal(bridgeSecret({ SECRET: "kept", SECRET_COMMAND: "  " }, "SECRET"), "kept");
});

test("a bridge secret can come from the first line a command prints", () => {
  const env = { SECRET_COMMAND: node("process.stdout.write('  two words  \\r\\nnotes about it\\n')") };
  assert.equal(bridgeSecret(env, "SECRET"), "  two words  ");
});

test("a secret command that fails, prints nothing or hangs is refused without repeating its output", () => {
  const fails = (script: string, message: string, timeoutMs?: number) => {
    assert.throws(
      () => bridgeSecret({ SECRET_COMMAND: node(script) }, "SECRET", timeoutMs),
      (error: Error) => error.message === message && !error.cause,
    );
  };
  fails("process.stdout.write('half-a-secret'); process.exit(3)", "SECRET_COMMAND failed.");
  fails("process.stdout.write('\\nsecond line')", "SECRET_COMMAND printed nothing.");
  fails("setTimeout(() => {}, 30000)", "SECRET_COMMAND failed.", 500);
});

test("a secret given both ways is refused", () => {
  assert.throws(() => bridgeSecret({ SECRET: "one", SECRET_COMMAND: node("0") }, "SECRET"), /SECRET or SECRET_COMMAND, not both/);
});

test("the bridge program takes its password and token from commands", () => {
  const program = fileURLToPath(new URL("../../../../bridge/cumulus-bridge.mjs", import.meta.url));
  const run = (env: Record<string, string>) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", program], {
      encoding: "utf8",
      timeout: 30_000,
      // Nothing of the caller's environment: a real token there must not reach this run.
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env },
    });

  // The password is accepted, so the program goes on to the token, which is not an app password.
  const badToken = run({
    MAIL_BRIDGE_PASSWORD_COMMAND: node("console.log('local password')"),
    MAIL_BRIDGE_TOKEN_COMMAND: node("console.log('not-an-app-password')"),
  });
  assert.equal(badToken.status, 1);
  assert.match(badToken.stderr, /Set MAIL_BRIDGE_TOKEN to an app password/);
  assert.doesNotMatch(badToken.stderr + badToken.stdout, /local password|not-an-app-password/);

  const failed = run({ MAIL_BRIDGE_PASSWORD_COMMAND: node("process.exit(1)") });
  assert.equal(failed.status, 1);
  assert.equal(failed.stderr.trim(), "MAIL_BRIDGE_PASSWORD_COMMAND failed.");
});
