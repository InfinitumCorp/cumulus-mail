import test from "node:test";
import assert from "node:assert/strict";
import { openMailbox } from "./mailbox.ts";
import type { ProtectedEnvelope } from "./model.ts";
import type { MailQuery } from "./query.ts";
import { burnProtectedLink, issueProtectedLink, readProtectedLink } from "./protect-store.ts";
import { createHarness, profile } from "./test-support.ts";

const TENANT = "protect-a";

function envelope(readsLeft: number, selfDestruct = false): ProtectedEnvelope {
  return {
    salt: "c2FsdA",
    iv: "aXY",
    ciphertext: "Y2lwaGVy",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    readsLeft,
    selfDestruct,
    iterations: 210_000,
  };
}

async function setup() {
  const harness = await createHarness();
  await openMailbox(harness.db, TENANT, profile(TENANT, "pat@cumuluscloud.app"));
  return harness;
}

test("each burn takes one read; the last read deletes the link", async (t) => {
  const { db, close } = await setup();
  t.after(close);
  const { token } = await issueProtectedLink(db, TENANT, envelope(3));
  await burnProtectedLink(db, token);
  let view = await readProtectedLink(db, token);
  assert.equal(view.readsLeft, 2);
  assert.equal(view.envelope.readsLeft, 2);
  await burnProtectedLink(db, token);
  view = await readProtectedLink(db, token);
  assert.equal(view.readsLeft, 1);
  await burnProtectedLink(db, token);
  await assert.rejects(() => readProtectedLink(db, token), /does not exist/);
  // Burning a link that is gone is a no-op.
  await burnProtectedLink(db, token);
});

test("a self-destructing link is deleted on its first burn", async (t) => {
  const { db, close } = await setup();
  t.after(close);
  const { token } = await issueProtectedLink(db, TENANT, envelope(5, true));
  await burnProtectedLink(db, token);
  await assert.rejects(() => readProtectedLink(db, token), /does not exist/);
});

test("the burn locks the row inside one transaction (no lost reads under concurrent opens)", async (t) => {
  const { db, close } = await setup();
  t.after(close);
  const { token } = await issueProtectedLink(db, TENANT, envelope(3));
  const seen: Array<{ inTx: boolean; text: string }> = [];
  let inTx = false;
  const recording: MailQuery = {
    query: (text, params) => {
      seen.push({ inTx, text });
      return db.query(text, params);
    },
    async transaction(run) {
      inTx = true;
      try {
        return await run();
      } finally {
        inTx = false;
      }
    },
  };
  await burnProtectedLink(recording, token);
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((entry) => entry.inTx), "every query runs in the transaction");
  assert.match(seen[0]!.text, /for update/);
  assert.equal((await readProtectedLink(db, token)).readsLeft, 2);
});
