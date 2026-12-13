import assert from "node:assert/strict";
import net from "node:net";
import { test, type TestContext } from "node:test";
import { createBridgeMailbox } from "./client.ts";
import { createLocalImapServer, LOCAL_LIMITS } from "./local-server.ts";

const PASSWORD = "secret-pass";

async function start(t: TestContext, limits: Parameters<typeof createLocalImapServer>[2] = {}) {
  const offline = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  const mailbox = createBridgeMailbox({ server: "https://mail.example.test", token: "cmb_test", fetch: offline });
  const server = createLocalImapServer(mailbox, PASSWORD, limits);
  const sockets: net.Socket[] = [];
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const { port } = server.address() as net.AddressInfo;

  return function connect() {
    const socket = net.connect(port, "127.0.0.1");
    sockets.push(socket);
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => (text += chunk));
    socket.on("error", () => {});
    const closed = new Promise<string>((resolve) => socket.on("close", () => resolve(text)));
    const until = (part: string) =>
      new Promise<void>((resolve, reject) => {
        const check = () => {
          if (text.includes(part)) resolve();
        };
        socket.on("data", check);
        socket.on("close", () => reject(new Error(`closed before ${part}`)));
        check();
      });
    return { socket, closed, until };
  };
}

const bounded = { timeout: 15_000 };

test("local bridge: the defaults respect the 30 minute idle minimum", () => {
  assert.ok(LOCAL_LIMITS.idleMs >= 30 * 60_000);
});

test("local bridge: the third wrong password hangs up, and nothing behind it is answered", bounded, async (t) => {
  const client = (await start(t))();
  client.socket.write(`a LOGIN me wrong\r\nb LOGIN me wrong\r\nc LOGIN me wrong\r\nd LOGIN me ${PASSWORD}\r\n`);
  const text = await client.closed;
  assert.ok(text.endsWith("c NO LOGIN\r\n* BYE too many failed logins\r\n"), text);
});

test("local bridge: LOGOUT closes the connection", bounded, async (t) => {
  const client = (await start(t))();
  client.socket.write("a LOGOUT\r\nb NOOP\r\n");
  const text = await client.closed;
  assert.ok(text.endsWith("* BYE\r\na OK LOGOUT\r\n"), text);
});

test("local bridge: a client that never logs in is dropped, one that did is kept until idle", bounded, async (t) => {
  const connect = await start(t, { loginMs: 300, idleMs: 1_200 });
  const user = connect();
  user.socket.write(`a LOGIN me ${PASSWORD}\r\n`);
  await user.until("a OK LOGIN");
  const stranger = connect();
  stranger.socket.write("a NOOP\r\n");
  assert.ok((await stranger.closed).includes("* BYE login timeout"));
  user.socket.write("b NOOP\r\n");
  await user.until("b OK NOOP");
  const text = await user.closed;
  assert.ok(text.includes("* BYE idle timeout"), text);
  assert.ok(!text.includes("login timeout"), text);
});

test("local bridge: connections over the cap are refused", bounded, async (t) => {
  const connect = await start(t, { maxConnections: 1 });
  const first = connect();
  await first.until("* OK");
  assert.equal(await connect().closed, "");
  first.socket.write("a NOOP\r\n");
  await first.until("a OK NOOP");
});

test("local bridge: an endless line closes the connection", bounded, async (t) => {
  const client = (await start(t, { maxLine: 100 }))();
  await client.until("* OK");
  client.socket.write("x".repeat(101));
  assert.ok((await client.closed).includes("* BYE line too long"));
});

test("local bridge: the default login queue fits inside the login deadline", () => {
  assert.ok(LOCAL_LIMITS.maxConnections * LOCAL_LIMITS.failureDelayMs < LOCAL_LIMITS.loginMs);
});

/** Send one LOGIN on a new connection; resolves with the time the answer took. */
async function timedLogin(connect: Awaited<ReturnType<typeof start>>, password: string): Promise<number> {
  const client = connect();
  await client.until("* OK");
  const began = performance.now();
  client.socket.write(`a LOGIN me ${password}\r\n`);
  await client.until(password === PASSWORD ? "a OK LOGIN" : "a NO LOGIN");
  return performance.now() - began;
}

test("local bridge: wrong passwords on earlier connections slow every later LOGIN", bounded, async (t) => {
  const connect = await start(t, { freeFailures: 2, failureDelayMs: 300 });
  await timedLogin(connect, "wrong");
  await timedLogin(connect, "wrong");
  // Timers may fire a millisecond or so early.
  assert.ok((await timedLogin(connect, "wrong")) >= 290);
  assert.ok((await timedLogin(connect, PASSWORD)) >= 290);
});

test("local bridge: parallel guesses are checked one after another", bounded, async (t) => {
  const connect = await start(t, { freeFailures: 1, failureDelayMs: 200 });
  const times = await Promise.all([1, 2, 3, 4].map(() => timedLogin(connect, "wrong")));
  assert.ok(Math.max(...times) >= 590, String(times));
});

test("local bridge: wrong passwords are forgotten after a quiet period", bounded, async (t) => {
  const connect = await start(t, { freeFailures: 1, failureDelayMs: 5_000, failureMemoryMs: 100 });
  await timedLogin(connect, "wrong");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok((await timedLogin(connect, PASSWORD)) < 4_000);
});
