import test from "node:test";
import assert from "node:assert/strict";
import { isValidMeetCode, meetDisplayName, meetPeerId, newMeetCode, normalizeMeetCode } from "./room.ts";

/** A deterministic stand-in for crypto.getRandomValues (fills 1, 2, 3, …). */
function countingRandom() {
  let next = 0;
  return (bytes: Uint8Array) => {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = (next += 1) % 251;
    return bytes;
  };
}

test("a new code is three groups of lowercase letters", () => {
  const code = newMeetCode(countingRandom());
  assert.match(code, /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  assert.ok(isValidMeetCode(code));
  // The same deterministic source draws the same code; the real one does not repeat.
  assert.equal(code, newMeetCode(countingRandom()));
  assert.notEqual(newMeetCode(), newMeetCode());
});

test("the join field accepts sloppy input and refuses the rest", () => {
  assert.equal(normalizeMeetCode(" ABC-DEFG-HIJ "), "abc-defg-hij");
  assert.equal(normalizeMeetCode("abc defg hij"), "abc-defg-hij");
  assert.equal(normalizeMeetCode("abcdefghij"), "abc-defg-hij");
  // Ten letters regroup even when the dashes sat in the wrong places.
  assert.equal(normalizeMeetCode("abc-defgh-ij"), "abc-defg-hij");
  assert.equal(normalizeMeetCode("abc-defg"), "");
  assert.equal(normalizeMeetCode("123-4567-890"), "");
  assert.equal(normalizeMeetCode(""), "");
});

test("peer ids are hex and differ per device", () => {
  const one = meetPeerId(countingRandom());
  assert.match(one, /^[0-9a-f]{16}$/);
  assert.notEqual(one, meetPeerId());
});

test("the roster shows a name, never an address", () => {
  assert.equal(meetDisplayName("Alex Reid"), "Alex Reid");
  assert.equal(meetDisplayName("  "), "Guest");
  assert.equal(meetDisplayName(undefined), "Guest");
  assert.equal(meetDisplayName("a\r\nb".padEnd(200, "x")).length, 60);
});

test("tiles of devices that left are dropped, the rest kept", async () => {
  const { pruneRemotes } = await import("./room.ts");
  const remotes = new Map([
    ["a", 1],
    ["b", 2],
    ["c", 3],
  ]);
  assert.equal(pruneRemotes(remotes, ["a", "c"]), true);
  assert.deepEqual([...remotes.keys()], ["a", "c"]);
  assert.equal(pruneRemotes(remotes, ["a", "c", "d"]), false);
  assert.equal(pruneRemotes(remotes, []), true);
  assert.equal(remotes.size, 0);
});

test("a tile's name is the announced one, then the roster's, never the device id", async () => {
  const { remoteName } = await import("./room.ts");
  assert.equal(remoteName("Alex", "Roster"), "Alex");
  assert.equal(remoteName(undefined, "Roster"), "Roster");
  assert.equal(remoteName("", ""), "Guest");
  assert.equal(remoteName(undefined, undefined), "Guest");
});
