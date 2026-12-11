import assert from "node:assert/strict";
import { test } from "node:test";
import { createSmtpTransport, dotStuff, type SmtpSocket } from "./smtp.ts";

/** A relay that answers each command from a script; unknown commands get 250. */
function relay(greeting: string, replies: Record<string, string>) {
  const sent: string[] = [];
  const queue: string[] = [...greeting.split("\n")];
  const socket: SmtpSocket = {
    async write(data) {
      if (queue.length === 0 && sent.at(-1) === "DATA" && data.endsWith("\r\n.\r\n")) {
        queue.push("250 queued");
        return;
      }
      const line = data.replace(/\r\n$/, "");
      sent.push(line);
      const verb = line.split(" ")[0]!.toUpperCase();
      queue.push(...(replies[verb] ?? (verb === "DATA" ? "354 go" : verb === "QUIT" ? "221 bye" : "250 ok")).split("\n"));
    },
    async readLine() {
      const line = queue.shift();
      if (line === undefined) throw new Error("nothing to read");
      return line;
    },
    async startTls() {},
    async close() {},
  };
  return { sent, dial: async () => socket };
}

const envelope = { from: "ada@cumuluscloud.app", to: ["bea@example.org", "cy@example.org"], raw: "Subject: hi\r\n\r\nbody\r\n" };

test("a relay that rejects our credentials or our session is retried, not bounced", async () => {
  for (const [greeting, replies] of [
    ["220 relay", { AUTH: "535 5.7.8 Authentication credentials invalid" }],
    ["554 5.3.2 relay closed for maintenance", {}],
    ["220 relay", { EHLO: "550 go away" }],
  ] as const) {
    const { dial } = relay(greeting, replies);
    const transport = createSmtpTransport({ host: "relay.test", port: 587, security: "none", user: "u", password: "p", helo: "cumuluscloud.app", dial });
    const results = await transport.send(envelope);
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(result.ok, false);
      assert.equal(result.ok === false && result.permanent, false, `${greeting} ${JSON.stringify(replies)}: temporary`);
      assert.equal(result.ok === false && result.status, "4.0.0");
    }
  }
});

test("a 5xx about the message or a recipient is still permanent", async () => {
  const sender = relay("220 relay", { MAIL: "550 5.7.1 sender rejected" });
  const rejected = await createSmtpTransport({ host: "relay.test", port: 25, security: "none", helo: "cumuluscloud.app", dial: sender.dial }).send(envelope);
  assert.ok(rejected.every((r) => r.ok === false && r.permanent && r.status === "5.7.1"));

  const recipient = relay("220 relay", { RCPT: "550 5.1.1 no such user" });
  const unknown = await createSmtpTransport({ host: "relay.test", port: 25, security: "none", helo: "cumuluscloud.app", dial: recipient.dial }).send(envelope);
  assert.ok(unknown.every((r) => r.ok === false && r.permanent && r.status === "5.1.1"));
});

test("dot-stuffing touches only dots at the start of an SMTP line, not after a lone CR or U+2028", () => {
  assert.equal(dotStuff(".a\r\n.b"), "..a\r\n..b\r\n.\r\n");
  assert.equal(dotStuff("a\u2028.b\rx\r.y\n.z\n"), "a\u2028.b\rx\r.y\r\n..z\r\n.\r\n");
});

test("an invalid recipient address fails that recipient permanently; the others are still sent", async () => {
  const { sent, dial } = relay("220 relay", {});
  const transport = createSmtpTransport({ host: "relay.test", port: 25, security: "none", helo: "cumuluscloud.app", dial });
  const results = await transport.send({ ...envelope, to: ["bea@example.org", "bad one@example.org", "cy@example.org"] });
  assert.deepEqual(
    results.map((r) => [r.recipient, r.ok, r.ok === false ? `${r.permanent} ${r.status}` : ""]),
    [
      ["bad one@example.org", false, "true 5.1.3"],
      ["bea@example.org", true, ""],
      ["cy@example.org", true, ""],
    ],
  );
  assert.ok(sent.includes("DATA"));
  assert.ok(!sent.some((line) => line.includes("bad one")));
});
