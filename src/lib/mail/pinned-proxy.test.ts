import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import net from "node:net";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);

async function listen(onConnection: (socket: net.Socket) => void) {
  const server = net.createServer(onConnection);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as net.AddressInfo).port };
}

// NODE_USE_ENV_PROXY is read when Node starts, so the client runs in a child. Through a proxy the
// pinned `lookup` never runs: the proxy resolves the name itself, undoing the DNS-rebinding check.
test("pinned requests connect to the checked address even when an env proxy is configured", async () => {
  let proxied = 0;
  const hellos: string[] = [];
  const proxy = await listen((socket) => {
    proxied += 1;
    socket.destroy();
  });
  const target = await listen((socket) => {
    socket.once("data", (chunk) => {
      hellos.push(chunk.toString("latin1"));
      socket.destroy();
    });
  });

  const script = `
    const { nodePinnedPost } = await import(${JSON.stringify(new URL("./categories.ts", import.meta.url).href)});
    const { pinnedGet } = await import(${JSON.stringify(new URL("./pgp-keys.ts", import.meta.url).href)});
    const url = "https://unsub.rebind.example:${target.port}/u";
    const post = await nodePinnedPost();
    await post(new URL(url), "127.0.0.1", "x", AbortSignal.timeout(5000)).catch(() => {});
    await pinnedGet(url, "127.0.0.1", 1000, AbortSignal.timeout(5000)).catch(() => {});
    process.exit(0);
  `;
  const proxyUrl = `http://127.0.0.1:${proxy.port}`;
  try {
    await run(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], {
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: "",
        no_proxy: "",
      },
      timeout: 30_000,
    });
  } finally {
    proxy.server.close();
    target.server.close();
  }

  assert.equal(proxied, 0, "a pinned request went to the proxy");
  assert.equal(hellos.length, 2);
  for (const hello of hellos) assert.match(hello, /unsub\.rebind\.example/);
});
