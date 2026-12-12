import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// `npm test` is what CI and both deploy workflows run before shipping. A hand-written file list there
// silently drops every test file it does not name (a merge on 29 Nov left 122 of 599 app tests running),
// so the script must keep the globs that pick up every test file.
//
// The globs are double-quoted, not single-quoted: npm runs scripts through cmd.exe on Windows, which
// passes single quotes through literally, so node --test received a filename like `'src/**/*.test.ts'`
// and collected zero tests while still exiting green. Double quotes survive cmd.exe and are stripped
// by POSIX shells, so node's own glob expansion (node >= 21) sees the pattern on every platform.
test("npm test runs every test file, by glob", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const glob of ['"scripts/**/*.test.mjs"', '"src/**/*.test.ts"', '"workers/**/*.test.ts"']) {
    assert.ok(scripts.test.includes(glob), `npm test must include ${glob}`);
  }
  assert.doesNotMatch(scripts.test, /src\/lib\/[\w/-]+\.test\.ts/, "npm test must not list single test files");
});

// A single hung test (an unresolved promise, a socket nobody closes) would otherwise stall `npm test`
// until the hourly merge job's outer timeout kills it, with no hint which test hung. A per-test timeout
// on both node --test invocations turns that into a named failure.
test("npm test sets a per-test timeout on every node --test run", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const runs = scripts.test.split("&&").map((s) => s.trim()).filter((s) => /\bnode\b.*--test\b/.test(s));
  assert.equal(runs.length, 2, "expected two node --test invocations");
  for (const run of runs) {
    const m = run.match(/--test-timeout=(\d+)/);
    assert.ok(m, `missing --test-timeout in: ${run}`);
    const ms = Number(m[1]);
    assert.ok(ms >= 30_000 && ms <= 600_000, `--test-timeout should be 30s..10min, got ${ms}`);
  }
});
