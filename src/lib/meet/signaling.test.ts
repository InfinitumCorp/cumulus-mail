import test from "node:test";
import assert from "node:assert/strict";
import { createHarness } from "../mail/test-support.ts";
import {
  cleanPeer,
  cleanPeerName,
  cleanRoom,
  cleanSignal,
  leaveRoom,
  MAX_DEVICES_PER_MAILBOX,
  MAX_ICE_BYTES,
  MAX_MEET_PEERS,
  MAX_PENDING_SIGNALS,
  MAX_SIGNAL_BYTES,
  PEER_TTL_MS,
  PeerNotYoursError,
  pollRoom,
  postSignal,
  RoomFullError,
  sweepExpiredMeet,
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
  // The cap counts UTF-8 bytes: 40K Cyrillic letters are 80 KB, though only 40K UTF-16 units.
  assert.equal(cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "ice", payload: "ж".repeat(40_000) }), null);
  assert.ok(cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "offer", payload: "ж".repeat(30_000) }));
  // An ICE candidate is small: a big "ice" signal is refused at a much lower cap.
  assert.equal(cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "ice", payload: "x".repeat(MAX_ICE_BYTES) }), null);
  assert.ok(cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "ice", payload: { candidate: "candidate:1 1 udp 2122260223 192.0.2.1 54321 typ host", sdpMid: "0", sdpMLineIndex: 0 } }));
});

test("roster names are one line, cut by code point", () => {
  assert.equal(cleanPeerName("Dana\nLev\u0007"), "Dana Lev");
  const name = cleanPeerName("a".repeat(59) + "😀😀");
  assert.equal([...name].length, 60);
  assert.ok(name.endsWith("😀"), "the emoji is kept whole");
  assert.equal(cleanPeerName("x\ud800y"), "xy", "lone surrogates are dropped");
  assert.equal(cleanPeerName(42), "");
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

test("one mailbox can't fill a room with made-up device ids", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  for (let index = 0; index < MAX_DEVICES_PER_MAILBOX; index += 1) {
    await pollRoom(db, "meet-squat", ROOM, `${index}`.padStart(16, "a"), "Squatter", 0);
  }
  await assert.rejects(() => pollRoom(db, "meet-squat", ROOM, "cccccccccccccccc", "Squatter", 0), RoomFullError);
  // Its existing devices keep polling, and another mailbox still gets in.
  await pollRoom(db, "meet-squat", ROOM, "0".padStart(16, "a"), "Squatter", 0);
  const other = await pollRoom(db, "meet-guest", ROOM, "dddddddddddddddd", "Guest", 0);
  assert.equal(other.peers.length, MAX_DEVICES_PER_MAILBOX);
});

test("joins arriving at once never pass MAX_MEET_PEERS", async (t) => {
  const { db: single, close } = await createHarness();
  t.after(close);
  // PGlite is one connection, so BEGIN/COMMIT from side-by-side calls interleave there. Production passes
  // sql.transaction (its own pooled connection each, where the per-room advisory lock serializes them);
  // model that by running one transaction at a time. A cap check outside the transaction still races.
  let chain: Promise<unknown> = Promise.resolve();
  const db = {
    query: single.query,
    transaction<T>(run: () => Promise<T>): Promise<T> {
      const next = chain.then(run, run);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const joins = Array.from({ length: MAX_MEET_PEERS + 4 }, (_, index) =>
    pollRoom(db, `meet-rush-${index}`, ROOM, `${index}`.padStart(16, "e"), `Rush ${index}`, 0),
  );
  const results = await Promise.allSettled(joins);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, MAX_MEET_PEERS);
  const rows = await single.query<{ n: string | number }>(`select count(*) as n from cumulus_mail.rtc_peers where room = $1`, [ROOM]);
  assert.equal(Number(rows[0]!.n), MAX_MEET_PEERS);
});

test("a device's signal backlog is bounded", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  await db.query(
    `insert into cumulus_mail.rtc_signals (room, sender, recipient, kind, payload)
     select $1, $2, $3, 'ice', 'null' from generate_series(1, $4::int)`,
    [ROOM, ONE, TWO, MAX_PENDING_SIGNALS],
  );
  const ice = cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "ice", payload: null })!;
  await assert.rejects(() => postSignal(db, "meet-a", ice), { name: "RateLimitedError" });
  // Once the device reads and the backlog expires, signals flow again; other devices are unaffected.
  await db.query(`delete from cumulus_mail.rtc_signals where room = $1 and recipient = $2`, [ROOM, TWO]);
  await postSignal(db, "meet-a", ice);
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

test("a device id belongs to its mailbox: no spoofed signals, no takeover, no kicking", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  const EVE = "eeeeeeeeeeeeeeee";
  await pollRoom(db, "meet-eve", ROOM, EVE, "Eve", 0);

  // Eve read ONE off the roster; she can't send as ONE...
  const spoof = cleanSignal({ room: ROOM, from: ONE, to: TWO, kind: "offer", payload: { sdp: "evil" } })!;
  await assert.rejects(() => postSignal(db, "meet-eve", spoof), PeerNotYoursError);
  // ...nor poll as ONE (which would read ONE's queue and rename it)...
  await postSignal(db, "meet-b", cleanSignal({ room: ROOM, from: TWO, to: ONE, kind: "answer", payload: {} })!);
  await assert.rejects(() => pollRoom(db, "meet-eve", ROOM, ONE, "Not Dana", 0), PeerNotYoursError);
  // ...nor make ONE leave.
  await leaveRoom(db, "meet-eve", ROOM, ONE);
  const mine = await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  assert.equal(mine.signals.length, 1, "ONE's queue is intact");
  const seen = await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  assert.deepEqual(seen.peers.find((peer) => peer.id === ONE), { id: ONE, name: "Dana" });
  assert.equal(seen.signals.length, 0, "nothing spoofed arrived");
  // A sender with no live device in the room is refused too.
  await assert.rejects(
    () => postSignal(db, "meet-a", cleanSignal({ room: ROOM, from: "cccccccccccccccc", to: TWO, kind: "ice", payload: {} })!),
    PeerNotYoursError,
  );
});

test("signals queued for an expired device are dropped before its id can be claimed again", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  await postSignal(db, "meet-b", cleanSignal({ room: ROOM, from: TWO, to: ONE, kind: "offer", payload: { sdp: "x" } })!);
  const later = Date.now() + PEER_TTL_MS + 1000;
  await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0, later);
  const claimed = await pollRoom(db, "meet-eve", ROOM, ONE, "Eve", 0, later);
  assert.deepEqual(claimed.signals, []);
});

test("the scheduled sweep clears expired rosters and signals in rooms nobody polls", async (t) => {
  const { db, close } = await createHarness();
  t.after(close);
  const OTHER = "xyz-wxyz-xyz";
  await pollRoom(db, "meet-a", ROOM, ONE, "Dana", 0);
  await pollRoom(db, "meet-b", ROOM, TWO, "Lev", 0);
  await postSignal(db, "meet-b", cleanSignal({ room: ROOM, from: TWO, to: ONE, kind: "offer", payload: { sdp: "x" } })!);
  // A room that is still live keeps its roster and queue.
  await pollRoom(db, "meet-c", OTHER, ONE, "Ana", 0);
  await pollRoom(db, "meet-d", OTHER, TWO, "Ivo", 0);
  await postSignal(db, "meet-d", cleanSignal({ room: OTHER, from: TWO, to: ONE, kind: "ice", payload: {} })!);

  assert.deepEqual(await sweepExpiredMeet(db), { peers: 0, signals: 0 }, "nothing expired yet");
  const later = Date.now() + PEER_TTL_MS + 1000;
  await pollRoom(db, "meet-c", OTHER, ONE, "Ana", 0, later);
  await pollRoom(db, "meet-d", OTHER, TWO, "Ivo", 0, later);
  const swept = await sweepExpiredMeet(db, later);
  assert.deepEqual(swept, { peers: 2, signals: 1 });
  assert.equal((await db.query(`select 1 from cumulus_mail.rtc_peers where room = $1`, [ROOM])).length, 0);
  assert.equal((await db.query(`select 1 from cumulus_mail.rtc_signals where room = $1`, [ROOM])).length, 0);
  assert.equal((await db.query(`select 1 from cumulus_mail.rtc_peers where room = $1`, [OTHER])).length, 2);
  assert.equal((await db.query(`select 1 from cumulus_mail.rtc_signals where room = $1`, [OTHER])).length, 1);
});
