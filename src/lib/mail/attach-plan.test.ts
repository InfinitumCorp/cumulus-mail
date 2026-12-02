import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_ATTACH_FILE, NOTE_BOTH, NOTE_FULL, NOTE_TOO_LARGE, planAttachments } from "./attach-plan.ts";

const small = (name: string) => ({ name, size: 1024 });

test("files up to 25 MB are attached in order", () => {
  const plan = planAttachments([small("a"), { name: "b", size: MAX_ATTACH_FILE }], 0);
  assert.deepEqual(plan.take, [0, 1]);
  assert.equal(plan.note, "");
});

test("a file over 25 MB is refused, with no link made", () => {
  const plan = planAttachments([small("a"), { name: "film.mov", size: MAX_ATTACH_FILE + 1 }, small("c")], 0);
  assert.deepEqual(plan.take, [0, 2]);
  assert.equal(plan.note, NOTE_TOO_LARGE);
});

test("the eighth file is the last; the rest are reported", () => {
  const plan = planAttachments([small("a"), small("b"), small("c")], 6);
  assert.deepEqual(plan.take, [0, 1]);
  assert.equal(plan.note, NOTE_FULL);
});

test("both limits at once give one sentence", () => {
  const plan = planAttachments([{ name: "big", size: MAX_ATTACH_FILE * 2 }, small("a"), small("b")], 7);
  assert.deepEqual(plan.take, [1]);
  assert.equal(plan.note, NOTE_BOTH);
});
