import assert from "node:assert/strict";
import { test } from "node:test";
import { loadToken, saveToken, type Runner } from "./keychain.ts";

const TOKEN = "cmb_abcdefghijklmnop0123456789_-";

function recorder(stdout = "", code = 0) {
  const calls: Array<{ command: string; args: string[]; stdin: string }> = [];
  const run: Runner = async (command, args, stdin) => {
    calls.push({ command, args, stdin });
    return { code, stdout };
  };
  return { calls, run };
}

test("the secret goes over stdin on every platform, never on the command line", async () => {
  for (const platform of ["darwin", "win32", "linux"] as const) {
    const { calls, run } = recorder();
    await saveToken(TOKEN, { platform, home: "/h", run });
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.stdin.includes(TOKEN), platform);
    assert.ok(!calls[0]!.args.join(" ").includes(TOKEN), platform);
  }
});

test("only an app password is stored or returned", async () => {
  const { calls, run } = recorder();
  await assert.rejects(saveToken("cmb_x; rm -rf /", { platform: "darwin", home: "/h", run }));
  await assert.rejects(saveToken("hunter2", { platform: "linux", home: "/h", run }));
  assert.equal(calls.length, 0);
  assert.equal(await loadToken({ platform: "linux", home: "/h", run: recorder(`${TOKEN}\n`).run }), TOKEN);
  assert.equal(await loadToken({ platform: "linux", home: "/h", run: recorder("not a token").run }), null);
  assert.equal(await loadToken({ platform: "darwin", home: "/h", run: recorder(TOKEN, 44).run }), null);
  const failing: Runner = async () => {
    throw new Error("ENOENT");
  };
  assert.equal(await loadToken({ platform: "linux", home: "/h", run: failing }), null);
  await assert.rejects(saveToken(TOKEN, { platform: "win32", home: "/h", run: recorder("", 1).run }), /Could not save/);
});

test("Windows keeps the DPAPI blob in the bridge folder, quoted for PowerShell", async () => {
  const { calls, run } = recorder();
  await saveToken(TOKEN, { platform: "win32", home: "C:/Users/O'Brien/.cumulus-bridge", run });
  assert.equal(calls[0]!.command, "powershell.exe");
  const expected = String.raw`-Path 'C:\Users\O''Brien\.cumulus-bridge\app-password.dpapi'`;
  assert.ok(calls[0]!.args.at(-1)!.endsWith(expected));
});
