import assert from "node:assert/strict";
import { test } from "node:test";
import { blobFile, blobObjectKey } from "../../../src/lib/storage/driver.ts";
import { readFile } from "node:fs/promises";
import { createHarness, profile } from "../../../src/lib/mail/test-support.ts";
import { openMailbox } from "../../../src/lib/mail/mailbox.ts";
import { handleEmail } from "./index.ts";
import { openWorkerIngest } from "./bindings.ts";
import { INF512_PREFIX } from "../../../src/lib/mail/field-crypto.ts";
import { Inf5Error, inf512MasterFromKeys, openInf512Gcm } from "../../../src/lib/crypto/inf512.ts";
import { ALG_GCM, parseHeader } from "../../../third_party/inf512-v1/src/format.ts";

const KEY = "ab".repeat(32);
const PLAIN = "Stored by the binding wiring.";

function workerEnv(
  harness: Awaited<ReturnType<typeof createHarness>>,
  flag: { closed: boolean },
  bucket = "",
) {
  return {
    HYPERDRIVE: {
      connectionString: "postgres://db.example:5432/postgres?sslmode=require",
    },
    SUPABASE_S3_ENDPOINT: "https://percackrrhhreusasspr.storage.supabase.co/storage/v1/s3",
    SUPABASE_S3_REGION: "us-east-1",
    SUPABASE_S3_ACCESS_KEY_ID: "key",
    SUPABASE_S3_SECRET_ACCESS_KEY: "secret",
    ...(bucket ? { SUPABASE_S3_BUCKET: bucket } : {}),
    MAIL_BLOB_KEY: KEY,
    CUMULUS_ALLOW_SUPABASE: "1",
    MAIL_DOMAIN: "cumuluscloud.app",
    ingestHooks: {
      async connect(connectionString: string) {
        assert.match(connectionString, /sslmode=require/);
        assert.equal(/sslmode=disable/i.test(connectionString), false);
        return {
          query: (text: string, params?: unknown[]) => harness.db.query(text, params),
          end: async () => {
            flag.closed = true;
          },
        };
      },
      createDriver(options: { bucket: string; endpoint?: string; forcePathStyle?: boolean }) {
        assert.equal(options.bucket, bucket || "cumulus-mail");
        assert.equal(options.endpoint, "https://percackrrhhreusasspr.storage.supabase.co/storage/v1/s3");
        assert.equal(options.forcePathStyle, undefined);
        return harness.driver;
      },
    },
  };
}

test("Hyperdrive wiring stores an encrypted blob and closes the client", async () => {
  const previousKey = process.env.MAIL_BLOB_KEY;
  const previousAllow = process.env.CUMULUS_ALLOW_SUPABASE;
  const harness = await createHarness();
  const closed = { closed: false };
  const env = workerEnv(harness, closed);
  try {
    await openMailbox(
      harness.db,
      "wire-ada",
      profile("wire-ada", "wire.ada@cumuluscloud.app", "Ada"),
    );
    const raw = new TextEncoder().encode(
      [
        "From: Leah <leah@cumuluscloud.app>",
        "To: Ada <wire.ada@cumuluscloud.app>",
        "Subject: Wiring",
        "Content-Type: text/plain",
        "",
        PLAIN,
      ].join("\r\n"),
    );
    const stored = await handleEmail(
      { from: "leah@cumuluscloud.app", to: "wire.ada@cumuluscloud.app", raw },
      env,
    );
    assert.equal(stored.stored.length, 1);
    const rows = await harness.db.query<{ subject: string; body: string; raw_key: string }>(
      `select subject, body, raw_key from cumulus_mail.messages where tenant_id = $1 and id = $2`,
      ["wire-ada", stored.stored[0]],
    );
    assert.equal(rows[0]?.subject.includes("Wiring"), false);
    assert.equal(rows[0]?.body.includes(PLAIN), false);
    const blobId = rows[0]?.raw_key ?? "";
    assert.equal(blobObjectKey("wire-ada", blobId), `tenants/wire-ada/${blobId}`);
    const onDisk = await readFile(blobFile(harness.root, "wire-ada", blobId));
    assert.equal(onDisk.includes(Buffer.from(PLAIN)), false);
    const opened = await harness.storageFor("wire-ada").get(blobId);
    assert.equal(opened?.body.byteLength, raw.byteLength);
    assert.equal(closed.closed, true);
  } finally {
    if (previousKey === undefined) delete process.env.MAIL_BLOB_KEY;
    else process.env.MAIL_BLOB_KEY = previousKey;
    if (previousAllow === undefined) delete process.env.CUMULUS_ALLOW_SUPABASE;
    else process.env.CUMULUS_ALLOW_SUPABASE = previousAllow;
    await harness.close();
  }
});

test("a missing Hyperdrive binding still refuses to store mail", async () => {
  await assert.rejects(
    () =>
      handleEmail(
        { from: "a@cumuluscloud.app", to: "b@cumuluscloud.app", raw: new Uint8Array() },
        {},
      ),
    /not deployed/,
  );
  await assert.rejects(() => openWorkerIngest({}), /not deployed/);
});

test("sslmode=disable is refused before a connection is opened", async () => {
  let connected = false;
  await assert.rejects(
    () =>
      openWorkerIngest({
        HYPERDRIVE: { connectionString: "postgres://db.example:5432/postgres?sslmode=disable" },
        SUPABASE_S3_ENDPOINT: "https://percackrrhhreusasspr.storage.supabase.co/storage/v1/s3",
        SUPABASE_S3_ACCESS_KEY_ID: "key",
        SUPABASE_S3_SECRET_ACCESS_KEY: "secret",
        MAIL_BLOB_KEY: KEY,
        CUMULUS_ALLOW_SUPABASE: "1",
        ingestHooks: {
          connect: async () => {
            connected = true;
            throw new Error("should not connect");
          },
        },
      }),
    /sslmode=disable/,
  );
  assert.equal(connected, false);
});

test("the inbound worker accepts the string Hyperdrive actually gives it (<id>.hyperdrive.local, sslmode=disable)", async () => {
  let connected = "";
  const opened = await openWorkerIngest({
    HYPERDRIVE: { connectionString: "postgres://postgres:pw@547414fe3a8b737a87dd17ca93df4b52.hyperdrive.local:5432/postgres?sslmode=disable" },
    SUPABASE_S3_ENDPOINT: "https://percackrrhhreusasspr.storage.supabase.co/storage/v1/s3",
    SUPABASE_S3_ACCESS_KEY_ID: "key",
    SUPABASE_S3_SECRET_ACCESS_KEY: "secret",
    MAIL_BLOB_KEY: KEY,
    CUMULUS_ALLOW_SUPABASE: "1",
    ingestHooks: {
      connect: async (connectionString: string) => {
        connected = connectionString;
        return { query: async () => [], end: async () => undefined };
      },
      createDriver: () => ({ kind: "s3", put: async () => undefined, get: async () => new Uint8Array(), delete: async () => undefined, probe: async () => true }),
    },
  });
  assert.match(connected, /hyperdrive\.local/);
  await opened.close?.();
});

test("a rotated key ring reaches the worker: new mail is sealed under the current key", async () => {
  const saved = Object.fromEntries(
    ["MAIL_BLOB_KEY", "MAIL_BLOB_KEYS", "CUMULUS_ALLOW_SUPABASE", "INF512_MASTER_KEY"].map((k) => [k, process.env[k]]),
  );
  // A dedicated INF512_MASTER_KEY would take precedence over the ring; this test is about the ring.
  delete process.env.INF512_MASTER_KEY;
  const CURRENT = "cd".repeat(32);
  const harness = await createHarness();
  const env = { ...workerEnv(harness, { closed: false }), MAIL_BLOB_KEYS: `1:${CURRENT},0:${KEY}` };
  try {
    await openMailbox(harness.db, "wire-ring", profile("wire-ring", "wire.ring@cumuluscloud.app", "Ring"));
    const raw = new TextEncoder().encode(
      ["From: Leah <leah@cumuluscloud.app>", "To: Ring <wire.ring@cumuluscloud.app>", "Subject: Ring", "Content-Type: text/plain", "", PLAIN].join("\r\n"),
    );
    const stored = await handleEmail({ from: "leah@cumuluscloud.app", to: "wire.ring@cumuluscloud.app", raw }, env);
    const rows = await harness.db.query<{ subject: string; raw_key: string }>(
      `select subject, raw_key from cumulus_mail.messages where tenant_id = $1 and id = $2`,
      ["wire-ring", stored.stored[0]],
    );
    // Fields are inf512-v1 since #236: "cm2." + base64url(INF5 AES-256-GCM envelope). The envelope has no
    // key id, so "sealed under the current key" is proven by opening it: the current key (id 1, first in
    // MAIL_BLOB_KEYS) opens it, and the retired key 0 must not.
    const sealedSubject = rows[0]!.subject;
    assert.ok(sealedSubject.startsWith(INF512_PREFIX), "field: inf512-v1 (cm2.) form");
    const field = new Uint8Array(Buffer.from(sealedSubject.slice(INF512_PREFIX.length), "base64url"));
    assert.deepEqual([...field.subarray(0, 8)], [0x49, 0x4e, 0x46, 0x35, 1, ALG_GCM, 1, 0], "field: INF5 v1 GCM header");
    assert.equal(parseHeader(field).alg, ALG_GCM);
    const opened = openInf512Gcm(inf512MasterFromKeys(new Uint8Array(Buffer.from(CURRENT, "hex"))), "meta", "wire-ring", field);
    assert.equal(new TextDecoder().decode(opened), "Ring", "field: opens under the current key 1");
    assert.throws(
      () => openInf512Gcm(inf512MasterFromKeys(new Uint8Array(Buffer.from(KEY, "hex"))), "meta", "wire-ring", field),
      Inf5Error,
      "field: the retired key 0 must not open it",
    );
    const blob = await readFile(blobFile(harness.root, "wire-ring", rows[0]!.raw_key));
    assert.deepEqual([blob[0], blob[1]], [2, 1], "blob: v2 layout, key 1");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await harness.close();
  }
});
