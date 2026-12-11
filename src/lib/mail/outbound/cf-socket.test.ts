import assert from "node:assert/strict";
import { test } from "node:test";
import { dialWith, type CfConnect } from "./cf-socket.ts";
import { fakeConnect } from "./cf-fake.ts";
import { createSmtpTransport } from "./smtp.ts";

test("SMTP over Workers sockets: STARTTLS upgrades the stream and the message is accepted", async () => {
  const log = { connects: [] as Array<{ host: string; port: number; secure: string }>, lines: [] as string[], tls: 0 };
  const transport = createSmtpTransport({
    host: "smtp.example.org",
    port: 587,
    security: "starttls",
    user: "relay",
    password: "pw",
    helo: "cumuluscloud.app",
    dial: dialWith(fakeConnect(log)),
  });
  const results = await transport.send({ from: "ada@cumuluscloud.app", to: ["bea@example.org"], raw: "Subject: hi\r\n\r\nhello\r\n" });
  assert.deepEqual(results.map((result) => result.ok), [true]);
  assert.deepEqual(log.connects, [{ host: "smtp.example.org", port: 587, secure: "starttls" }]);
  assert.equal(log.tls, 1);
  assert.deepEqual(log.lines.slice(0, 4), ["EHLO cumuluscloud.app", "STARTTLS", "EHLO cumuluscloud.app", `AUTH PLAIN ${Buffer.from("\0relay\0pw").toString("base64")}`]);
  assert.ok(log.lines.includes("RCPT TO:<bea@example.org>"));
  assert.ok(log.lines.some((line) => line.startsWith("<data ")));
});

test("implicit TLS asks Workers for a TLS socket from the start", async () => {
  const log = { connects: [] as Array<{ host: string; port: number; secure: string }>, lines: [] as string[], tls: 1 };
  const transport = createSmtpTransport({ host: "smtp.example.org", port: 465, security: "tls", helo: "x.example", dial: dialWith(fakeConnect(log)) });
  const [result] = await transport.send({ from: "ada@cumuluscloud.app", to: ["bea@example.org"], raw: "x" });
  assert.equal(result?.ok, true);
  assert.equal(log.connects[0]?.secure, "on");
});

test("a relay that stops answering is closed after the timeout instead of hanging the run", async () => {
  let closed = 0;
  const silent: CfConnect = () => ({
    readable: new ReadableStream<Uint8Array>(),
    writable: new WritableStream<Uint8Array>(),
    opened: Promise.resolve(),
    startTls() {
      return this;
    },
    async close() {
      closed += 1;
    },
  });
  const socket = await dialWith(silent, 20)("smtp.example.org", 587, false);
  await assert.rejects(() => socket.readLine(), /SMTP timeout/);
  assert.equal(closed, 1);
});

test("a reply line that never ends is refused, not buffered forever", async () => {
  const chunk = new TextEncoder().encode("2".repeat(4096));
  const flood: CfConnect = () => ({
    readable: new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    }),
    writable: new WritableStream<Uint8Array>(),
    opened: Promise.resolve(),
    startTls() {
      return this;
    },
    async close() {},
  });
  const socket = await dialWith(flood, 1000)("smtp.example.org", 587, false);
  await assert.rejects(() => socket.readLine(), /too long/);
});
