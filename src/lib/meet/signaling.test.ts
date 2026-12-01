import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "../mail/test-support.ts";
import { TenantAccessError } from "../storage/adapter.ts";
import {
  cleanPeer,
  cleanRoom,
  cleanSignal,
  leaveRoom,
  MAX_MEET_PEERS,
  MAX_SIGNAL_BYTES,
  PEER_TTL_MS,
  pollRoom,
  postSignal,
  RoomFullError,
} from "./signaling.ts";

const ROOM = "abc-defg-hij";
const ONE = "aaaaaaaaaaaaaaaa";
const TWO = "bbbbbbbbbbbbbbbb";

test("rooms are normalized meet codes, peers are hex ids", () => {
  assert.equal(cleanRoom(" ABC-DEFG-HIJ "), ROOM);
  assert.equal(cleanRoom("abcdefghij"), ROOM);
  assert.equal(cleanRoom("abc-defg"), null);
  assert.equal(cleanRoom(42), null);
  assert.equal(cleanPeer(ONE), ONE);
  assert.equal(cleanPeer("ABC"), null);
  assert.equal(cleanPeer("a".repeat(33)), null);
});

test("signals are validated whole and capped", () => {
  const signal = cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "offer", payload: { sdp: "x" } });
  assert.equal(signal?.room, ROOM);
  assert.equal(signal?.kind, "offer");
  assert.equal(signal?.payload, '{"sdp":"x"}');
  assert.equal(cleanSignal({ room: ROOM, from: ONE, to: ONE, kind: "offer", payload: {} }), null, "no signals to self");
  assert.equal(cleanSignal({ room: "nope", from: ONE, to: TWO, kind: "offer", payload: {} }), null);
  assert.equal(cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "media", payload: {} }), null);
  assert.equal(cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "ice", payload: "x".repeat(MAX_SIGNAL_BYTES) }), null);
  assert.equal(cleanSignal(null), null);
});

test("two devices see each other in the roster and signals arrive once", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  const first = await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  assert.deepEqual(first.peers, []);
  const second = await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  assert.deepEqual(second.peers, [{ id: ONE, name: "Dana" }]);
  // The first device only sees the second after its next poll.
  const again = await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  assert.deepEqual(again.peers, [{ id: TWO, name: "Lev" }]);

  const offer = cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "offer", payload: { type: "offer", sdp: "…" } })!;
  await postSignal(db, "meet-a", offer);
  const got = await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  assert.equal(got.signals.length, 1);
  assert.equal(got.signals[0]!.from, ONE);
  assert.equal(got.signals[0]!.kind, "offer");
  assert.deepEqual(got.signals[0]!.payload, { type: "offer", sdp: "…" });
  // The cursor the client keeps means a signal is delivered once.
  const after = await pollRoom(db, "meet-b", ROOM, TWO, "Lev", got.signals[0]!.id);
  assert.deepEqual(after.signals, []);
});

test("a room of MAX_MEET_PEERS other devices refuses one more", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  for (let index = 0; index < MAX_MEET_PEERS; index += 1) {
    const peer = `${index}`.padStart(16, "0");
    await pollRoom(db, `meet-${index}`, ROOM, peer, `Peer ${index}`, 0);
  }
  await assert.rejects(() => pollRoom(db, "meet-late", ROOM, "ffffffffffffffff", "Late", 0), RoomFullError);
  // An existing member still polls fine.
  const ok = await pollRoom(db, "meet-0", ROOM, "0000000000000000", "Peer 0", 0);
  assert.equal(ok.peers.length, MAX_MEET_PEERS - 1);
});

test("leaving drops the roster row at once and drains the queue", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  await postSignal(db, "meet-a", cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "ice", payload: {} })!);
  await leaveRoom(db, "meet-b", ROOM, TWO);
  const after = await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  assert.deepEqual(after.peers, [], "the leaver is off the roster immediately");
  const queued = await db.query<{ id: string }>(
    `select id from cumulus_mail.rtc_signals where room = $1 and recipient = $2`,
    [ROOM, TWO],
  );
  assert.deepEqual(queued, []);
});

test("a roster row nobody refreshes expires", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  // Poll far enough in the future that the first row is stale; it is dropped before the roster is read.
  const later = Date.now() + PEER_TTL_MS + 1000;
  const second = await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0, later);
  assert.deepEqual(second.peers, []);
});

test("a device id belongs to its mailbox: no polling, speaking or leaving as someone else's device", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  await postSignal(db, "meet-a", cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "offer", payload: { sdp: "real" } })!);

  // Mallory saw TWO on the roster and polls with it: refused, and Lev's offer stays his.
  await assert.rejects(() => pollRoom(db, "meet-m", ROOM, TWO, "Lev", 0), TenantAccessError);
  const owner = await db.query<{ tenant_id: string }>(`select tenant_id from cumulus_mail.rtc_peers where room = $1 and peer = $2`, [ROOM, TWO]);
  assert.equal(owner[0]!.tenant_id, "meet-b");

  // Mallory posts as Dana's device, or to a device that is not in the room: refused.
  await assert.rejects(
    () => postSignal(db, "meet-m", cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "offer", payload: { sdp: "fake" } })!),
    TenantAccessError,
  );
  await assert.rejects(
    () => postSignal(db, "meet-a", cleanSignal({ room: ROOM, from: ONE, to: "ffffffffffffffff", kind: "ice", payload: {} })!),
    TenantAccessError,
  );
  const got = await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  assert.deepEqual(got.signals.map((signal) => signal.payload), [{ sdp: "real" }]);

  // Mallory tries to make Lev leave: nothing happens.
  await leaveRoom(db, "meet-m", ROOM, TWO);
  const roster = await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  assert.deepEqual(roster.peers, [{ id: TWO, name: "Lev" }]);

  // Once Lev has left, the id is free again.
  await leaveRoom(db, "meet-b", ROOM, TWO);
  await pollRoom(db, "meet-m", ROOM, TWO, "Mallory", 0);
});
