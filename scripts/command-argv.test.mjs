import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandArgv, runTool } from "./command-argv.mjs";

test("a command override splits on whitespace", () => {
  assert.deepEqual(commandArgv("pg_dump"), ["pg_dump"]);
  assert.deepEqual(commandArgv("  docker exec -i pg   pg_dump "), ["docker", "exec", "-i", "pg", "pg_dump"]);
  assert.throws(() => commandArgv("  "), /empty command/);
  assert.throws(() => commandArgv(undefined), /empty command/);
  assert.deepEqual(commandArgv(["C:/Program Files/x.exe", "-v"]), ["C:/Program Files/x.exe", "-v"]);
  assert.throws(() => commandArgv([]), /empty command/);
});

test("arguments reach the tool verbatim: no shell expansion of $, backticks or quotes", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-tool-"));
  const out = join(dir, "out.txt");
  const url = 'postgres://u:p$HOME`id`"x"@h/db';
  runTool([process.execPath], ["-e", "process.stdout.write(process.argv[1])", url], { stdoutFile: out });
  assert.equal(readFileSync(out, "utf8"), url);
});

test("stdin is read from a file", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-tool-"));
  const input = join(dir, "in.sql");
  const out = join(dir, "out.txt");
  writeFileSync(input, "select 1;");
  runTool([process.execPath], ["-e", "process.stdin.pipe(process.stdout)"], { stdinFile: input, stdoutFile: out });
  assert.equal(readFileSync(out, "utf8"), "select 1;");
});

test("a failing or missing tool throws", () => {
  assert.throws(() => runTool([process.execPath], ["-e", "process.exit(4)"]), /exit 4/);
  assert.throws(() => runTool("definitely-not-a-real-tool-xyz", []), /could not start/);
});
