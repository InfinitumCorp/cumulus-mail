import assert from "node:assert/strict";
import { test } from "node:test";
import { recipientView } from "./delivery.ts";
import type { MailMessage } from "./model.ts";

const NOW = Date.parse("2026-12-12T12:00:00.000Z");

function sent(overrides: Partial<MailMessage> = {}): MailMessage {
  return {
    id: "m-1",
    threadId: "t-1",
    folder: "sent",
    from: { name: "Ada", email: "ada@cumuluscloud.app" },
    to: [{ name: "Bea", email: "bea@cumuluscloud.app" }],
    cc: [],
    subject: "Hello",
    body: "Plain body",
    at: "2026-12-12T11:59:00.000Z",
    unread: false,
    starred: true,
    labels: ["Work"],
    ...overrides,
  };
}

test("the recipient's copy drops state the sender's client wrote", () => {
  const view = recipientView(
    sent({
      snoozeUntil: "9999-01-01T00:00:00.000Z",
      auth: { spf: "pass", dkim: "pass", dmarc: "pass" } as unknown as MailMessage["auth"],
      headers: { "List-Unsubscribe": "<https://evil.example/u>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      geo: { country: "US" } as unknown as MailMessage["geo"],
      delivery: [{ email: "x@y.example", status: "outbound", detail: "forged" }],
      extra: { scheduleAt: "2030-01-01T00:00:00.000Z", heldUntil: "2030-01-01T00:00:00.000Z", readReceipt: "accepted", pgp: true, zeroAccess: true },
    }),
    NOW,
  );
  assert.equal(view.snoozeUntil, undefined);
  assert.equal(view.auth, undefined);
  assert.equal(view.headers, undefined);
  assert.equal(view.geo, undefined);
  assert.equal(view.delivery, undefined);
  assert.equal(view.extra, undefined, "schedule, accepted receipt and unbacked pgp/zero-access claims are dropped");
  assert.deepEqual(view.labels, []);
  assert.equal(view.starred, false);
  assert.equal(view.unread, true);
  assert.equal(view.subject, "Hello");
  assert.equal(view.body, "Plain body");
  assert.equal(view.at, "2026-12-12T11:59:00.000Z");
});

test("an arrival time in the future becomes now; an unreadable one too", () => {
  assert.equal(recipientView(sent({ at: "9999-01-01T00:00:00.000Z" }), NOW).at, new Date(NOW).toISOString());
  assert.equal(recipientView(sent({ at: "not a date" }), NOW).at, new Date(NOW).toISOString());
});

test("protection, cloud links, an auto-reply mark and a receipt request are kept", () => {
  const protection = { salt: "s", iv: "i", ciphertext: "c", expiresAt: "2026-12-20T00:00:00.000Z", readsLeft: 3, selfDestruct: false, iterations: 600000 };
  const cloudLinks = [{ name: "a.pdf", size: 10, href: "https://drive.example/a", expiresAt: "2026-12-20T00:00:00.000Z" }];
  const view = recipientView(sent({ extra: { protection, cloudLinks, autoReply: true, readReceipt: "requested" } }), NOW);
  assert.deepEqual(view.extra, { protection, cloudLinks, autoReply: true, readReceipt: "requested" });
});

test("pgp and zero-access marks are kept only when the fields are ciphertext", () => {
  const armored = "-----BEGIN PGP MESSAGE-----\n...\n-----END PGP MESSAGE-----";
  assert.deepEqual(recipientView(sent({ body: armored, extra: { pgp: true } }), NOW).extra, { pgp: true });
  assert.deepEqual(
    recipientView(sent({ body: "cmh1.body", subject: "cmh1.subject", extra: { pgp: true, zeroAccess: true } }), NOW).extra,
    { pgp: true, zeroAccess: true },
  );
  assert.deepEqual(recipientView(sent({ body: "cmh1.body", subject: "readable", extra: { pgp: true, zeroAccess: true } }), NOW).extra, { pgp: true });
});
