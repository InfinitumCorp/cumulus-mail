import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildBridge } from "./build-bridge.mjs";

test("the bridge bundles to one file that imports only Node builtins and runs without TypeScript flags", async () => {
  const { file, sha256 } = await buildBridge();
  const source = readFileSync(file, "utf8");
  assert.ok(source.startsWith("#!/usr/bin/env node\n"));
  const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  assert.deepEqual(imports.filter((name) => !name.startsWith("node:")), []);
  assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), sha256);
  assert.equal(readFileSync(`${file}.sha256`, "utf8"), `${sha256}  cumulus-bridge.mjs\n`);
  // Without a password it refuses to start, which proves it loaded and ran.
  let stderr = "";
  try {
    execFileSync(process.execPath, [file], { env: { PATH: process.env.PATH ?? "" }, stdio: "pipe" });
  } catch (error) {
    stderr = String(error.stderr);
  }
  assert.match(stderr, /Set MAIL_BRIDGE_PASSWORD/);
});
