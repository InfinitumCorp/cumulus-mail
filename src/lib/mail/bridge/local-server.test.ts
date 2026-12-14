import assert from "node:assert/strict";
import net from "node:net";
import { test, type TestContext } from "node:test";
import { createBridgeMailbox } from "./client.ts";
import { createLocalImapServer, LOCAL_LIMITS } from "./local-server.ts";

const PASSWORD = "secret-pass";

async function start(t: TestContext, limits: Parameters<typeof createLocalImapServer>[2] = {}, secret = PASSWORD) {
  const offline = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  const mailbox = createBridgeMailbox({ server: "https://mail.example.test", token: "cmb_test", fetch: offline });
  const server = createLocalImapServer(mailbox, secret, limits);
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

/** Send bytes, then wait for the reply that should follow them. */
async function say(client: ReturnType<Awaited<ReturnType<typeof start>>>, bytes: string | Buffer, expected: string) {
  client.socket.write(bytes);
  await client.until(expected);
}

test("local bridge: LOGIN takes literals, quotes and backslashes included", bounded, async (t) => {
  const password = 'pa"ss \\word {3}';
  const client = (await start(t, {}, password))();
  await client.until("* OK");
  await say(client, "a LOGIN {2}\r\n", "+ Ready\r\n");
  await say(client, `me {${password.length}}\r\n`, "+ Ready\r\n+ Ready\r\n");
  await say(client, `${password}\r\n`, "a OK LOGIN");
});

test("local bridge: a literal is counted in octets, also when a character is split between packets", bounded, async (t) => {
  const password = "пароль-секрет";
  const client = (await start(t, {}, password))();
  await client.until("* OK");
  const bytes = Buffer.from(password);
  await say(client, `a LOGIN me {${bytes.length}}\r\n`, "+ Ready");
  client.socket.write(bytes.subarray(0, 3));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await say(client, Buffer.concat([bytes.subarray(3), Buffer.from("\r\nb NOOP\r\n")]), "b OK NOOP");
  await client.until("a OK LOGIN");
});

test("local bridge: what is inside a literal is never run as a command", bounded, async (t) => {
  const client = (await start(t))();
  await client.until("* OK");
  const hidden = "x\r\nz NOOP";
  await say(client, `a LOGIN me {${hidden.length}}\r\n`, "+ Ready");
  await say(client, `${hidden}\r\n`, "a BAD invalid literal\r\n");
  await say(client, "b NOOP\r\n", "b OK NOOP");
  client.socket.write("c LOGOUT\r\n");
  assert.ok(!(await client.closed).includes("z OK"));
});

test("local bridge: no go-ahead for an oversized literal, another command before login, or APPEND", bounded, async (t) => {
  const client = (await start(t, { maxLine: 100 }))();
  await client.until("* OK");
  await say(client, "a LOGIN me {101}\r\n", "a BAD literal too large");
  await say(client, "b SELECT {5}\r\n", "b NO login required");
  await say(client, `c LOGIN me ${PASSWORD}\r\n`, "c OK LOGIN");
  await say(client, "d APPEND Sent {5}\r\n", "d NO [CANNOT]");
  await say(client, "e LOGOUT\r\n", "e OK LOGOUT");
  assert.ok(!(await client.closed).includes("+ Ready"));
});

test("local bridge: a non-synchronizing literal hangs up before its octets are read", bounded, async (t) => {
  const client = (await start(t))();
  client.socket.write("a LOGIN me {8+}\r\nz NOOP\r\n\r\n");
  const text = await client.closed;
  assert.ok(text.endsWith("* BYE non-synchronizing literals are not supported\r\n"), text);
});

test("local bridge: wrong passwords sent as literals count like any other", bounded, async (t) => {
  const client = (await start(t))();
  await client.until("* OK");
  for (const tag of ["a", "b", "c"]) {
    client.socket.write(`${tag} LOGIN me {5}\r\nwrong\r\n`);
    await client.until(`${tag} NO LOGIN`);
  }
  assert.ok((await client.closed).includes("* BYE too many failed logins"));
});

test("local bridge: IDLE pushes updates until DONE, and polls no more after it", bounded, async (t) => {
  const mail = (uid: number) => ({ uid, subject: "s", from: "a@example.test", to: "b@example.test", body: "x", seen: false, bytes: 1 });
  let count = 1;
  let refreshed = 0;
  const server = createLocalImapServer(
    {
      refresh: async () => void (refreshed += 1),
      snapshot: () => ({ uidvalidity: 7, uidnext: count + 1, messages: Array.from({ length: count }, (_, i) => mail(i + 1)) }),
    },
    PASSWORD,
    { idlePollMs: 50 },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const socket = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
  t.after(() => {
    socket.destroy();
    server.close();
  });
  let text = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => (text += chunk));
  const until = async (part: string) => {
    while (!text.includes(part)) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  socket.write(`a LOGIN me ${PASSWORD}\r\nb SELECT INBOX\r\nc IDLE\r\n`);
  await until("+ idling");
  count = 2;
  await until("* 2 EXISTS");
  socket.write("DONE\r\n");
  await until("c OK IDLE");
  const after = refreshed;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(refreshed, after);
  // A second IDLE polls again.
  socket.write("d IDLE\r\n");
  count = 3;
  await until("* 3 EXISTS");
});

test("local bridge: a poll still running across DONE does not start a second polling loop", bounded, async (t) => {
  let refreshed = 0;
  let release = () => {};
  const server = createLocalImapServer(
    {
      // The first call is SELECT's, the second is a poll that hangs until released.
      refresh: async () => {
        refreshed += 1;
        if (refreshed === 2) await new Promise<void>((resolve) => (release = resolve));
      },
      snapshot: () => ({ uidvalidity: 7, uidnext: 1, messages: [] }),
    },
    PASSWORD,
    { idlePollMs: 200 },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const socket = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
  t.after(() => {
    socket.destroy();
    server.close();
  });
  let text = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => (text += chunk));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  socket.write(`a LOGIN me ${PASSWORD}\r\nb SELECT INBOX\r\nc IDLE\r\n`);
  while (refreshed < 2) await wait(10);
  socket.write("DONE\r\nd IDLE\r\n");
  while (!text.includes("c OK IDLE\r\n+ idling")) await wait(10);
  release();
  await wait(1_000);
  // One loop makes about 5 calls in this second, two loops about 10.
  assert.ok(refreshed >= 4 && refreshed <= 8, String(refreshed));
});

test("local bridge: a partial FETCH that cuts a character sends exactly those bytes", bounded, async (t) => {
  const mail = { uid: 1, subject: "s", from: "a@example.test", to: "b@example.test", body: "é€", seen: false, bytes: 5 };
  const server = createLocalImapServer(
    { refresh: async () => {}, snapshot: () => ({ uidvalidity: 7, uidnext: 2, messages: [mail] }) },
    PASSWORD,
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const socket = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
  t.after(() => {
    socket.destroy();
    server.close();
  });
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.write(`a LOGIN me ${PASSWORD}\r\nb SELECT INBOX\r\nc FETCH 1 (BODY.PEEK[TEXT]<1.3>)\r\n`);
  while (!Buffer.concat(chunks).includes("c OK FETCH\r\n")) await new Promise((resolve) => setTimeout(resolve, 10));
  // "é€" is C3 A9 E2 82 AC: from octet 1, three octets are the end of one character and the start of the next.
  const reply = Buffer.concat([Buffer.from("BODY[TEXT]<1> {3}\r\n"), Buffer.from([0xa9, 0xe2, 0x82]), Buffer.from(")\r\nc OK FETCH\r\n")]);
  assert.ok(Buffer.concat(chunks).includes(reply), Buffer.concat(chunks).toString("hex"));
});

test("local bridge: an HTTP request is hung up on before its body is read as commands", bounded, async (t) => {
  const connect = await start(t);
  for (const request of ["POST / HTTP/1.1", "GET /x?y=1 HTTP/1.0", "OPTIONS * HTTP/1.1"]) {
    const client = connect();
    client.socket.write(`${request}\r\nHost: 127.0.0.1\r\n\r\na LOGIN me ${PASSWORD}\r\n`);
    const text = await client.closed;
    assert.ok(text.endsWith("* BYE this is an IMAP server, not HTTP\r\n"), text);
    assert.ok(!text.includes("a OK LOGIN"), text);
  }
});
