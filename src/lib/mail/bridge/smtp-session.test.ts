import assert from "node:assert/strict";
import { test } from "node:test";
import { BridgeApiError, type BridgeApi } from "./client.ts";
import { LoginGuard } from "./imap-session.ts";
import { pathAddress, replyForError, serveSmtp } from "./smtp-session.ts";

type Sent = { raw: string; recipients: string[] };

function harness(opts: { tls?: boolean; fail?: unknown; maxMessage?: number; guard?: LoginGuard } = {}) {
  const out: string[] = [];
  const sent: Sent[] = [];
  let ended = false;
  let tlsStarted = 0;
  const api = {
    submit: async (raw: Uint8Array, recipients: string[]) => {
      if (opts.fail) throw opts.fail;
      sent.push({ raw: new TextDecoder().decode(raw), recipients });
      return { messageId: "sm-1", duplicate: false, uidvalidity: 1, uid: 7 };
    },
  } as unknown as BridgeApi;
  const feed = serveSmtp(
    { api, password: "bridge-pass", guard: opts.guard ?? new LoginGuard(), tls: opts.tls ?? true, maxMessage: opts.maxMessage },
    { write: (d) => out.push(d), end: () => (ended = true), startTls: () => (tlsStarted += 1) },
  );
  const send = async (...lines: string[]) => {
    out.length = 0;
    feed(lines.map((l) => l + "\r\n").join(""));
    await new Promise((r) => setTimeout(r, 5));
    return out.join("");
  };
  return { send, feed, sent, ended: () => ended, tlsStarted: () => tlsStarted };
}

const plain = (pass: string) => btoa(`\u0000user\u0000${pass}`);

async function authed(h: ReturnType<typeof harness>) {
  await h.send("EHLO client");
  await h.send("STARTTLS");
  await h.send("EHLO client");
  assert.match(await h.send(`AUTH PLAIN ${plain("bridge-pass")}`), /^235 /);
}

test("STARTTLS first, then AUTH; EHLO advertises each in turn", async () => {
  const h = harness();
  const first = await h.send("EHLO client");
  assert.match(first, /250-STARTTLS/);
  assert.doesNotMatch(first, /AUTH/);
  assert.match(await h.send(`AUTH PLAIN ${plain("bridge-pass")}`), /^530 /);
  assert.match(await h.send("MAIL FROM:<a@b.c>"), /^530 /);
  assert.match(await h.send("STARTTLS"), /^220 /);
  assert.equal(h.tlsStarted(), 1);
  const second = await h.send("EHLO client");
  assert.match(second, /250-AUTH PLAIN LOGIN/);
  assert.doesNotMatch(second, /STARTTLS/);
});

test("plaintext pipelined after STARTTLS is dropped", async () => {
  const h = harness();
  await h.send("EHLO client");
  const reply = await h.send("STARTTLS", "AUTH PLAIN " + plain("bridge-pass"), "MAIL FROM:<x@y.z>");
  assert.equal(reply, "220 2.0.0 Ready to start TLS\r\n");
});

test("AUTH LOGIN works; wrong passwords count in the shared guard", async () => {
  const guard = new LoginGuard(3, 60_000);
  const h = harness({ guard });
  await h.send("EHLO c");
  await h.send("STARTTLS");
  await h.send("EHLO c");
  assert.match(await h.send("AUTH LOGIN"), /^334 VXNlcm5hbWU6/);
  assert.match(await h.send(btoa("user")), /^334 UGFzc3dvcmQ6/);
  assert.match(await h.send(btoa("wrong")), /^535 /);
  assert.match(await h.send(`AUTH PLAIN ${plain("nope")}`), /^535 /);
  assert.match(await h.send("AUTH PLAIN"), /^334 /);
  assert.match(await h.send(plain("nope2")), /^535 /);
  assert.match(await h.send(`AUTH PLAIN ${plain("bridge-pass")}`), /^454 /, "blocked after 3 failures, even with the right one");
});

test("a message goes to the server with its envelope, dot-unstuffed", async () => {
  const h = harness();
  await authed(h);
  assert.match(await h.send("MAIL FROM:<ada@cumuluscloud.app> SIZE=100"), /^250 /);
  assert.match(await h.send("RCPT TO:<leah@example.org>"), /^250 /);
  assert.match(await h.send("RCPT TO:<bob@example.org>"), /^250 /);
  assert.match(await h.send("DATA"), /^354 /);
  const done = await h.send("From: ada@cumuluscloud.app", "Subject: Hi", "", "..leading dot", "body", ".");
  assert.match(done, /^250 2\.0\.0 OK queued as sm-1/);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0]!.recipients, ["leah@example.org", "bob@example.org"]);
  assert.equal(h.sent[0]!.raw, "From: ada@cumuluscloud.app\r\nSubject: Hi\r\n\r\n.leading dot\r\nbody\r\n");
  // The transaction is over: a new one needs MAIL again.
  assert.match(await h.send("RCPT TO:<x@y.z>"), /^503 /);
});

test("oversized messages are refused, at MAIL SIZE and while reading DATA", async () => {
  const h = harness({ maxMessage: 20 });
  await authed(h);
  assert.match(await h.send("MAIL FROM:<a@b.c> SIZE=21"), /^552 /);
  await h.send("MAIL FROM:<a@b.c>");
  await h.send("RCPT TO:<d@e.f>");
  await h.send("DATA");
  assert.match(await h.send("x".repeat(30), "."), /^552 /);
  assert.equal(h.sent.length, 0);
});

test("a DATA line that never ends is not buffered past the cap", async () => {
  const h = harness({ maxMessage: 20 });
  await authed(h);
  await h.send("MAIL FROM:<a@b.c>");
  await h.send("RCPT TO:<d@e.f>");
  await h.send("DATA");
  h.feed("y".repeat(50));
  h.feed("y".repeat(50));
  assert.match(await h.send("", "."), /^552 /);
  assert.equal(h.sent.length, 0);
  assert.match(await h.send("NOOP"), /^250 /);
});

test("server refusals become SMTP replies; a revoked app password ends the session", async () => {
  const bcc = harness({ fail: new BridgeApiError("x", 400, "bcc_unsupported") });
  await authed(bcc);
  await bcc.send("MAIL FROM:<a@b.c>");
  await bcc.send("RCPT TO:<d@e.f>");
  await bcc.send("DATA");
  assert.match(await bcc.send("Subject: x", "", "y", "."), /^554 5\.7\.1 Bcc/);
  assert.equal(bcc.ended(), false);

  const revoked = harness({ fail: new BridgeApiError("x", 401, "unauthorized") });
  await authed(revoked);
  await revoked.send("MAIL FROM:<a@b.c>");
  await revoked.send("RCPT TO:<d@e.f>");
  await revoked.send("DATA");
  assert.match(await revoked.send("y", "."), /^535 /);
  assert.equal(revoked.ended(), true);
});

test("reply mapping and path parsing", () => {
  assert.match(replyForError(new BridgeApiError("x", 403, "submit_off")), /^554 .*off/);
  assert.match(replyForError(new BridgeApiError("x", 403, "not_own_address")), /^553 /);
  assert.match(replyForError(new BridgeApiError("x", 429, "rate_limited")), /^451 /);
  assert.match(replyForError(new Error("network")), /^451 /);
  assert.deepEqual(pathAddress("<a@b.c> SIZE=10"), { address: "a@b.c", params: "SIZE=10" });
  assert.deepEqual(pathAddress("<>"), { address: "", params: "" });
  assert.equal(pathAddress("a@b.c"), null);
  assert.equal(pathAddress("<a b@c>"), null);
});

test("QUIT closes; unknown commands get 502", async () => {
  const h = harness();
  assert.match(await h.send("FOOBAR"), /^502 /);
  assert.match(await h.send("QUIT"), /^221 /);
  assert.equal(h.ended(), true);
});
