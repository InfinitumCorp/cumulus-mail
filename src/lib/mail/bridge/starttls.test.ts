import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import tls from "node:tls";
import { parseImap } from "./imap-core.ts";
import { createLocalImapServer } from "./local-server.ts";

const PASSWORD = "secret-pass";
const bounded = { timeout: 15_000 };

// A throwaway certificate made for this run: no key is kept in the repository.
let dir = "";
let cert: Buffer;
let key: Buffer;
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), "bridge-tls-"));
  const args = "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=localhost";
  execFileSync("openssl", [...args.split(" "), "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "key.pem", "-out", "cert.pem"], {
    cwd: dir,
    stdio: "ignore",
  });
  cert = readFileSync(path.join(dir, "cert.pem"));
  key = readFileSync(path.join(dir, "key.pem"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

function reader(socket: net.Socket) {
  let text = "";
  socket.on("data", (chunk) => (text += chunk.toString("utf8")));
  socket.on("error", () => {});
  const closed = new Promise<string>((resolve) => socket.on("close", () => resolve(text)));
  const until = async (part: string) => {
    while (!text.includes(part)) {
      if (socket.destroyed) throw new Error(`closed before ${part}: ${text}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return text;
  };
  return { closed, until };
}

async function start(t: TestContext, options: Parameters<typeof createLocalImapServer>[2] = {}) {
  const mailbox = { refresh: async () => {}, snapshot: () => ({ uidvalidity: 7, uidnext: 1, messages: [] }) };
  const server = createLocalImapServer(mailbox, PASSWORD, { tls: { cert, key }, ...options });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const socket = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
  t.after(() => {
    socket.destroy();
    server.close();
  });
  return { socket, ...reader(socket) };
}

async function secure(socket: net.Socket) {
  socket.removeAllListeners("data");
  const client = tls.connect({ socket, ca: cert, host: "127.0.0.1" });
  const lines = reader(client);
  await new Promise<void>((resolve, reject) => {
    client.once("secureConnect", resolve);
    client.once("error", reject);
  });
  return { client, ...lines };
}

test("STARTTLS: no LOGIN in the clear, then a normal session over TLS", bounded, async (t) => {
  const plain = await start(t);
  plain.socket.write(`a CAPABILITY\r\nb LOGIN me ${PASSWORD}\r\nc LOGIN {2}\r\nd SELECT INBOX\r\n`);
  const before = await plain.until("d NO login required\r\n");
  assert.ok(before.includes("STARTTLS LOGINDISABLED\r\n"), before);
  assert.ok(before.includes("b NO [PRIVACYREQUIRED]"), before);
  assert.ok(before.includes("c NO [PRIVACYREQUIRED]") && !before.includes("+ Ready"), before);

  plain.socket.write("e STARTTLS\r\n");
  await plain.until("e OK");
  const { client, until } = await secure(plain.socket);
  client.write("f CAPABILITY\r\ng STARTTLS\r\n");
  const after = await until("g BAD");
  assert.ok(!after.includes("LOGINDISABLED") && !after.includes(" STARTTLS LOGIN"), after);
  client.write(`h LOGIN me ${PASSWORD}\r\ni SELECT {5}\r\n`);
  await until("+ Ready\r\n");
  client.write("INBOX\r\nj IDLE\r\n");
  await until("+ idling\r\n");
  client.write("DONE\r\nk LOGOUT\r\n");
  const text = await until("k OK LOGOUT\r\n");
  for (const tag of ["h OK", "i OK", "j OK"]) assert.ok(text.includes(tag), text);
});

test("STARTTLS: a command pipelined behind it is never run", bounded, async (t) => {
  const plain = await start(t);
  plain.socket.write(`a STARTTLS\r\nb LOGIN me ${PASSWORD}\r\n`);
  const text = await plain.closed;
  assert.ok(text.endsWith("* BYE data after STARTTLS\r\n"), text);
  assert.ok(!text.includes("b OK"), text);
});

test("STARTTLS: the idle timeout counts traffic inside TLS", bounded, async (t) => {
  const plain = await start(t, { idleMs: 600 });
  plain.socket.write("a STARTTLS\r\n");
  await plain.until("a OK");
  const { client, until, closed } = await secure(plain.socket);
  client.write(`b LOGIN me ${PASSWORD}\r\n`);
  await until("b OK LOGIN");
  // Busy for longer than the idle time in total, never idle that long.
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    client.write(`n${i} NOOP\r\n`);
    await until(`n${i} OK NOOP`);
  }
  assert.ok((await closed).includes("* BYE idle timeout"));
});

test("STARTTLS: not offered without a certificate", bounded, async (t) => {
  const plain = await start(t, { tls: undefined });
  plain.socket.write(`a CAPABILITY\r\nb STARTTLS\r\nc LOGIN me ${PASSWORD}\r\n`);
  const text = await plain.until("c OK LOGIN");
  assert.ok(!text.includes("STARTTLS LOGINDISABLED"), text);
  assert.ok(text.includes("b BAD"), text);
});

test("STARTTLS: an unusable certificate fails at startup", () => {
  const mailbox = { refresh: async () => {}, snapshot: () => null };
  assert.throws(() => createLocalImapServer(mailbox, PASSWORD, { tls: { cert: "no", key: "no" } }));
});

test("imap: a tag may hold punctuation, as openssl's STARTTLS client sends, but no specials", () => {
  for (const tag of [".", "a.1", "A-2", "x]", "#7"]) assert.equal(parseImap(`${tag} CAPABILITY`)?.tag, tag);
  for (const tag of ["*", "+", "a+", "%", "(a", "a{", 'a"', "a\\", "é", "a\u0001"]) {
    assert.equal(parseImap(`${tag} CAPABILITY`), null, JSON.stringify(tag));
  }
});
