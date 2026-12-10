import assert from "node:assert/strict";
import { test } from "node:test";
import type { CalEvent } from "./model.ts";
import { capEvents, MAX_EVENTS, sanitizeSettings } from "./settings.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const event = (id: string, sort: string, extra: Partial<CalEvent> = {}): CalEvent => ({
  id,
  title: id,
  whenLabel: sort,
  where: "",
  with: "",
  sort,
  ...extra,
});

test("a full calendar keeps a newly added invite; a past one-off event makes room", () => {
  const full = Array.from({ length: MAX_EVENTS }, (_, i) => event(`e${i}`, `2026-07-${String((i % 28) + 1).padStart(2, "0")}T10:00:00.000Z`));
  full[10] = event("past", "2025-01-01T10:00:00.000Z");
  const next = capEvents([...full, event("new-invite", "2026-08-01T10:00:00.000Z")], MAX_EVENTS, NOW);
  assert.equal(next.length, MAX_EVENTS);
  assert.ok(next.some((e) => e.id === "new-invite"));
  assert.ok(!next.some((e) => e.id === "past"));
  assert.equal(next[0]!.id, "e0");
});

test("a past event that still repeats, or has a later extra date, is not dropped for being past", () => {
  const events = [
    event("weekly", "2025-01-01T10:00:00.000Z", { rrule: "FREQ=WEEKLY" }),
    event("extra", "2025-01-01T10:00:00.000Z", { rdates: ["2027-01-01T10:00:00.000Z"] }),
    event("old", "2025-02-01T10:00:00.000Z"),
    event("older", "2024-02-01T10:00:00.000Z"),
    event("new", "2026-09-01T10:00:00.000Z"),
  ];
  assert.deepEqual(
    capEvents(events, 3, NOW).map((e) => e.id),
    ["weekly", "extra", "new"],
  );
});

test("with nothing past to drop, the earliest-added events go and the newest stays", () => {
  const events = Array.from({ length: 5 }, (_, i) => event(`f${i}`, "2027-01-01T10:00:00.000Z"));
  assert.deepEqual(capEvents(events, 3, NOW).map((e) => e.id), ["f2", "f3", "f4"]);
});

test("sanitizeSettings keeps the newest invite when the calendar is over the cap", () => {
  const events = Array.from({ length: MAX_EVENTS + 1 }, (_, i) => event(`g${i}`, "2099-01-01T10:00:00.000Z"));
  const settings = sanitizeSettings({ events });
  assert.equal(settings.events.length, MAX_EVENTS);
  assert.equal(settings.events.at(-1)!.id, `g${MAX_EVENTS}`);
});
