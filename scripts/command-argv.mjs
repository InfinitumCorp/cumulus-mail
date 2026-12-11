/**
 * Run an external tool without a shell.
 *
 * Commands such as `PG_DUMP="docker exec -i pg pg_dump"` are split on whitespace into argv (no quoting
 * rules: a program path with spaces is not supported), and every other argument, a database URL with
 * its password, say, is passed as one argv entry. Nothing is interpolated into a shell line, so a `$`,
 * backtick or quote in a URL can neither break the command nor run anything.
 */
import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";

/**
 * `"docker exec -i pg pg_dump"` -> `["docker", "exec", "-i", "pg", "pg_dump"]`. An array is taken as
 * argv already (for a program path with spaces).
 */
export function commandArgv(spec) {
  const argv = Array.isArray(spec) ? spec.map(String) : String(spec ?? "").trim().split(/\s+/).filter(Boolean);
  if (argv.length === 0) throw new Error("empty command");
  return argv;
}

/**
 * Run `spec args…`, with stdout written to `stdoutFile` and/or stdin read from `stdinFile`, and stderr
 * passed through. Throws with the exit status on failure.
 */
export function runTool(spec, args, { stdoutFile, stdinFile } = {}) {
  const [file, ...pre] = commandArgv(spec);
  const stdin = stdinFile ? openSync(stdinFile, "r") : "ignore";
  const stdout = stdoutFile ? openSync(stdoutFile, "w") : "ignore";
  try {
    const result = spawnSync(file, [...pre, ...args], { stdio: [stdin, stdout, "inherit"] });
    if (result.error) throw new Error(`${file} could not start: ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`${file} failed (${result.signal ? `signal ${result.signal}` : `exit ${result.status}`})`);
    }
  } finally {
    if (typeof stdin === "number") closeSync(stdin);
    if (typeof stdout === "number") closeSync(stdout);
  }
}
