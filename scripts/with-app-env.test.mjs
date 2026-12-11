import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  APP_ENV_REL_PATH,
  mergeAppEnv,
  parseAppEnv,
  projectRoot,
  quoteCmdArg,
  readAppEnv,
  spawnPlan,
  splitAssignments,
} from "./with-app-env.mjs";

const execFileAsync = promisify(execFile);
const WRAPPER = join(projectRoot(), "scripts/with-app-env.mjs");
const PRINT_FLAG = "process.stdout.write(String(process.env.VITE_AUTH_ENABLED));";

function makeWorkspace(appEnvJson) {
  const root = mkdtempSync(join(tmpdir(), "app-env-"));
  if (appEnvJson !== undefined) {
    mkdirSync(join(root, ".grok"), { recursive: true });
    writeFileSync(join(root, APP_ENV_REL_PATH), appEnvJson);
  }
  return root;
}

test("keeps VITE_-prefixed string entries", () => {
  assert.deepEqual(parseAppEnv('{"VITE_AUTH_ENABLED":"false"}'), {
    VITE_AUTH_ENABLED: "false",
  });
});

test("drops non-VITE keys, non-string values and malformed documents", () => {
  assert.deepEqual(parseAppEnv('{"DATABASE_URL":"postgres://x","VITE_N":1,"VITE_OK":"y"}'), {
    VITE_OK: "y",
  });
  assert.deepEqual(parseAppEnv("not json"), {});
  assert.deepEqual(parseAppEnv('["VITE_AUTH_ENABLED"]'), {});
  assert.deepEqual(parseAppEnv("null"), {});
});

test("a missing app-env.json is a clean no-op", () => {
  assert.deepEqual(readAppEnv(makeWorkspace()), {});
});

test("reads the app env from a workspace", () => {
  const root = makeWorkspace('{"VITE_AUTH_ENABLED":"false"}');
  assert.deepEqual(readAppEnv(root), { VITE_AUTH_ENABLED: "false" });
});

test("an explicit process-env override wins over the file", () => {
  const merged = mergeAppEnv(
    { VITE_AUTH_ENABLED: "false" },
    { VITE_AUTH_ENABLED: "true", PATH: "/usr/bin" },
  );
  assert.equal(merged.VITE_AUTH_ENABLED, "true");
  assert.equal(merged.PATH, "/usr/bin");
});

test("the template ships auth off", {
  skip: existsSync(join(projectRoot(), APP_ENV_REL_PATH))
    ? false
    : "no .grok/app-env.json in this checkout",
}, () => {
  assert.deepEqual(readAppEnv(projectRoot()), { VITE_AUTH_ENABLED: "false" });
});

test("vite loadEnv resolves the wrapped value", () => {
  // What `import.meta.env.VITE_AUTH_ENABLED` becomes: loadEnv prefix-matches
  // process.env, so the wrapper's merge has to land before Vite starts.
  // Do not `import { loadEnv } from "vite"` here — Vite 8 loads rolldown
  // native bindings that SIGSEGV the test worker under qemu-user.
  const root = makeWorkspace('{"VITE_AUTH_ENABLED":"false"}');
  const merged = mergeAppEnv(readAppEnv(root), { PATH: "/usr/bin" });
  assert.equal(merged.VITE_AUTH_ENABLED, "false");
});

test("the wrapped command runs with the app env applied", async () => {
  const root = makeWorkspace('{"VITE_AUTH_ENABLED":"false"}');
  const env = { ...process.env, GROK_APP_ENV_ROOT: root };
  delete env.VITE_AUTH_ENABLED;
  const { stdout } = await execFileAsync(
    process.execPath,
    [WRAPPER, process.execPath, "-e", PRINT_FLAG],
    { env },
  );
  assert.equal(stdout, "false");
});

test("the wrapped command sees an explicit override, not the file value", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [WRAPPER, process.execPath, "-e", PRINT_FLAG],
    { env: { ...process.env, VITE_AUTH_ENABLED: "true" } },
  );
  assert.equal(stdout, "true");
});

test("the wrapper propagates the command's exit code", async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [WRAPPER, process.execPath, "-e", "process.exit(3)"]),
    (err) => err.code === 3,
  );
});

test("a signal-killed command is never reported as success", async () => {
  // The wrapper's own SIGTERM handler must not swallow the re-raised signal:
  // a cancelled build reporting exit 0 is a silently passing gate.
  await assert.rejects(
    execFileAsync(process.execPath, [
      WRAPPER,
      process.execPath,
      "-e",
      "process.kill(process.pid, 'SIGTERM');setTimeout(() => {}, 1000);",
    ]),
    (err) => err.signal === "SIGTERM" || err.code !== 0,
  );
});

test("the CLI still runs when invoked through a symlinked path", async (t) => {
  // node realpaths import.meta.url but not process.argv[1], so a raw comparison
  // turns the wrapper into a no-op that exits 0 without starting anything.
  const link = join(mkdtempSync(join(tmpdir(), "app-env-link-")), "scripts");
  try {
    symlinkSync(join(projectRoot(), "scripts"), link);
  } catch (err) {
    // Directory symlinks need the SeCreateSymbolicLinkPrivilege; without it
    // (Windows, no Developer Mode / admin) the mechanism itself is unavailable,
    // so the test cannot run — skip it honestly instead of failing.
    if (err.code === "EPERM" || err.code === "EACCES" || err.code === "ENOTSUP") {
      t.skip(`directory symlinks not permitted (${err.code})`);
      return;
    }
    throw err;
  }
  const root = makeWorkspace('{"VITE_AUTH_ENABLED":"false"}');
  const env = { ...process.env, GROK_APP_ENV_ROOT: root };
  delete env.VITE_AUTH_ENABLED;
  const { stdout } = await execFileAsync(
    process.execPath,
    [join(link, "with-app-env.mjs"), process.execPath, "-e", PRINT_FLAG],
    { env },
  );
  assert.equal(stdout, "false");
});

test("off Windows the command spawns as given", () => {
  assert.deepEqual(spawnPlan("vite", ["build"], "linux"), { file: "vite", args: ["build"], options: {} });
  assert.deepEqual(spawnPlan("vite", ["dev"], "darwin"), { file: "vite", args: ["dev"], options: {} });
});

test("on Windows a bare tool name goes through cmd.exe so vite.cmd resolves", () => {
  const plan = spawnPlan("vite", ["dev", "--host", "0.0.0.0", "--port", "8080"], "win32", {
    ComSpec: String.raw`C:\Windows\system32\cmd.exe`,
  });
  assert.equal(plan.file, String.raw`C:\Windows\system32\cmd.exe`);
  assert.deepEqual(plan.args, ["/d", "/s", "/c", '"vite dev --host 0.0.0.0 --port 8080"']);
  assert.deepEqual(plan.options, { windowsVerbatimArguments: true });
  assert.equal(spawnPlan("vite", [], "win32", {}).file, "cmd.exe");
});

test("on Windows an absolute program or an .exe spawns directly", () => {
  const node = String.raw`C:\Program Files\nodejs\node.exe`;
  assert.deepEqual(spawnPlan(node, ["-v"], "win32", {}), { file: node, args: ["-v"], options: {} });
  assert.deepEqual(spawnPlan("git.exe", ["status"], "win32", {}).file, "git.exe");
  assert.equal(spawnPlan(String.raw`C:\tools\run.cmd`, [], "win32", {}).file, "cmd.exe");
  assert.equal(spawnPlan(String.raw`C:\tools\node`, [], "win32", {}).file, String.raw`C:\tools\node`);
});

test("cmd.exe arguments are quoted only when needed", () => {
  assert.equal(quoteCmdArg("build"), "build");
  assert.equal(quoteCmdArg("--port"), "--port");
  assert.equal(quoteCmdArg(""), '""');
  assert.equal(quoteCmdArg(String.raw`C:\Program Files\x`), String.raw`"C:\Program Files\x"`);
  assert.equal(quoteCmdArg('say "hi"'), '"say ""hi"""');
  assert.equal(quoteCmdArg("a&b"), '"a&b"');
});

test("leading NAME=value words become env assignments, the rest is the command", () => {
  assert.deepEqual(splitAssignments(["NITRO_PRESET=node-server", "vite", "build"]), {
    assignments: { NITRO_PRESET: "node-server" },
    command: "vite",
    args: ["build"],
  });
  assert.deepEqual(splitAssignments(["A=1", "B=", "node", "x=y"]), {
    assignments: { A: "1", B: "" },
    command: "node",
    args: ["x=y"],
  });
  assert.deepEqual(splitAssignments(["vite", "build"]), { assignments: {}, command: "vite", args: ["build"] });
  assert.equal(splitAssignments(["A=1"]).command, undefined);
});

test("an assignment reaches the command and beats the inherited value", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [WRAPPER, "NITRO_PRESET=node-server", process.execPath, "-e", "process.stdout.write(process.env.NITRO_PRESET)"],
    { env: { ...process.env, NITRO_PRESET: "vercel" } },
  );
  assert.equal(stdout, "node-server");
});

test("build:node and build:workers set their preset through the wrapper (no POSIX-only prefix)", () => {
  const { scripts } = JSON.parse(readFileSync(join(projectRoot(), "package.json"), "utf8"));
  assert.equal(scripts["build:node"], "node scripts/with-app-env.mjs NITRO_PRESET=node-server vite build");
  assert.equal(scripts["build:workers"], "node scripts/with-app-env.mjs NITRO_PRESET=cloudflare-module vite build");
});
