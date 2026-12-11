#!/usr/bin/env node
/**
 * Run a command with `.grok/app-env.json` merged into its environment.
 *
 * `dev`, `build` and `preview` all route through this wrapper, so the dev
 * server, the built bundle and the preview server can never disagree about
 * `VITE_AUTH_ENABLED` — a divergence that only shows up as a built-output
 * mismatch long after the fact. Anything that starts Vite directly bypasses it.
 *
 * Only `VITE_`-prefixed keys are honored: the file is a build flag carrier, not
 * a secret store, and only `VITE_` vars reach the browser anyway. A real
 * `process.env` entry always wins, so an explicit override still works.
 *
 * That precedence also means the file governs this workspace only. A deployed
 * build runs with the provider's project env, where the deployer sets
 * `VITE_AUTH_ENABLED` itself (today unconditionally `"true"`), so the deployed
 * flag is the platform's, not this file's.
 *
 * Vite picks the values up because `loadEnv` prefix-matches entries already in
 * `process.env`, which is why the merge has to happen before Vite starts.
 */
import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_ENV_REL_PATH = ".grok/app-env.json";

const VITE_PREFIX = "VITE_";

/**
 * Parse an app-env document, keeping only `VITE_`-prefixed string entries.
 * Anything unparseable is an empty environment — a workspace without the file
 * must behave exactly like today (auth on, no overrides).
 */
export function parseAppEnv(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const env = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!key.startsWith(VITE_PREFIX)) continue;
    if (typeof value !== "string") continue;
    env[key] = value;
  }
  return env;
}

/** The app env recorded under `root`, or `{}` when the file is absent. */
export function readAppEnv(root) {
  try {
    return parseAppEnv(readFileSync(join(root, APP_ENV_REL_PATH), "utf8"));
  } catch {
    return {};
  }
}

/** File values under the process environment: an explicit override wins. */
export function mergeAppEnv(appEnv, processEnv) {
  return { ...appEnv, ...processEnv };
}

/**
 * Translate a child's `exit` `(code, signal)` into this process's exit status.
 *
 * Do not re-raise the signal with `process.kill(process.pid, signal)`: under
 * qemu-user (amd64 image builds on an arm host) a self-directed signal is
 * routinely delivered as SIGSEGV to the wrong process, which takes down the
 * test worker and fails the image build. `128 + signo` is what a shell reports
 * for a signal-killed command, so a cancelled `vite build` is still a failure.
 */
export function exitStatusFromChild(code, signal) {
  if (signal) {
    const signo = osConstants.signals[signal];
    return 128 + (typeof signo === "number" ? signo : 1);
  }
  return code ?? 1;
}

/** The workspace root (this file lives in `<root>/scripts/`). */
export function projectRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

/**
 * Whether `moduleUrl` is the script node was asked to run.
 *
 * Both sides are resolved through symlinks: node realpaths `import.meta.url`
 * but leaves `process.argv[1]` as typed, so comparing them raw makes a CLI
 * launched through a symlinked path (`/tmp` on macOS) a silent no-op.
 */
export function isMainModule(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}

/**
 * Quote one argument for a cmd.exe command line (`cmd /d /s /c "…"`). Arguments with no
 * whitespace or cmd metacharacters pass through unchanged.
 */
export function quoteCmdArg(arg) {
  const value = String(arg);
  if (value !== "" && !/[\s"&|<>^()%!,;=]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * How to start `command args…` on `platform`.
 *
 * On Windows a bare tool name such as `vite` resolves to `node_modules/.bin/vite.cmd`, and
 * `spawn` cannot run a .cmd/.bat without a shell, so `npm run build`, `dev` and `preview`
 * died with `spawn vite ENOENT`. There the command goes through cmd.exe, built the way Node's
 * own `shell: true` builds it (but without the DEP0190 args-with-shell warning). An absolute
 * path or an explicit .exe/.com still spawns directly, and other platforms are unchanged.
 */
export function spawnPlan(command, args, platform = process.platform, env = process.env) {
  if (platform !== "win32") return { file: command, args, options: {} };
  const ext = win32.extname(command).toLowerCase();
  if (ext === ".exe" || ext === ".com" || (win32.isAbsolute(command) && ext !== ".cmd" && ext !== ".bat")) {
    return { file: command, args, options: {} };
  }
  const line = [command, ...args].map(quoteCmdArg).join(" ");
  return {
    file: env.ComSpec || env.COMSPEC || "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}

/**
 * Split leading `NAME=value` words off the argument list, the way a POSIX shell treats
 * `NAME=value command …`. package.json scripts put them after the wrapper
 * (`with-app-env.mjs NITRO_PRESET=node-server vite build`) so the same script runs under
 * cmd.exe, which has no such syntax. Like the shell form, they override the inherited env.
 */
export function splitAssignments(argv) {
  const assignments = {};
  let index = 0;
  for (; index < argv.length; index += 1) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(argv[index]);
    if (!match) break;
    assignments[match[1]] = match[2];
  }
  const [command, ...args] = argv.slice(index);
  return { assignments, command, args };
}

function main(argv) {
  const { assignments, command, args } = splitAssignments(argv);
  if (!command) {
    console.error("usage: node scripts/with-app-env.mjs [NAME=value…] <command> [args…]");
    process.exit(2);
  }
  const root = process.env.GROK_APP_ENV_ROOT?.trim() || projectRoot();
  const env = { ...mergeAppEnv(readAppEnv(root), process.env), ...assignments };
  const plan = spawnPlan(command, args, process.platform, env);
  const child = spawn(plan.file, plan.args, { stdio: "inherit", env, ...plan.options });
  // The dev server is long-running and is stopped by signalling this wrapper.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (err) => {
    console.error(`[with-app-env] failed to run ${command}:`, err?.message || err);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    process.exit(exitStatusFromChild(code, signal));
  });
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2));
}
