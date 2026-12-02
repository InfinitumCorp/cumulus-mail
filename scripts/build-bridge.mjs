/**
 * Bundle the local IMAP bridge into one file that runs on plain Node 20+ (no checkout, no TypeScript
 * flags, no npm install): `node cumulus-bridge.mjs`. Writes a SHA-256 next to it for the download page.
 * This is not signing (phase 4 in docs/imap-bridge.md); it is the artifact a signed package would wrap.
 *
 * Output:
 *   dist/bridge/cumulus-bridge.mjs
 *   dist/bridge/cumulus-bridge.mjs.sha256
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";

export const BRIDGE_OUT_DIR = "dist/bridge";
export const BRIDGE_FILE = "cumulus-bridge.mjs";

export async function buildBridge(root = resolve(fileURLToPath(new URL("..", import.meta.url)))) {
  const outDir = join(root, BRIDGE_OUT_DIR);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const bundle = await rolldown({
    input: join(root, "bridge/cumulus-bridge.mjs"),
    platform: "node",
    external: [/^node:/],
    treeshake: true,
  });
  const file = join(outDir, BRIDGE_FILE);
  try {
    await bundle.write({ file, format: "es", codeSplitting: false });
  } finally {
    await bundle.close();
  }
  const bytes = await readFile(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await writeFile(`${file}.sha256`, `${sha256}  ${BRIDGE_FILE}\n`);
  return { file, bytes: bytes.length, sha256 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { file, bytes, sha256 } = await buildBridge();
  console.log(`${file} (${bytes} bytes) sha256 ${sha256}`);
}
