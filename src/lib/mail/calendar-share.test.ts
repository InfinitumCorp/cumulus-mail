import assert from "node:assert/strict";
import { test } from "node:test";
import { shareRequest } from "./calendar-share.ts";
import { parseInvite } from "./invite.ts";

test("a shared invitation takes only a real address, and its text cannot add iCalendar lines", () => {
  const event = { id: "e1", title: "Plan; review, then\r\nATTENDEE:mailto:eve@example.com", whenLabel: "", where: "Room 1\nBEGIN:VALARM", with: "", sort: "2026-11-19T15:00:00.000Z" };
  assert.throws(() => shareRequest(event, { name: "Ada", email: "ada@cumuluscloud.app" }, "bea@cumuluscloud.app\r\nATTENDEE:mailto:eve@example.com", "m1"));
  assert.throws(() => shareRequest(event, { name: "Ada", email: "ada@cumuluscloud.app" }, "not an address", "m1"));
  const message = shareRequest(event, { name: "Ada", email: "ada@cumuluscloud.app" }, " Bea@CumulusCloud.app ", "m1");
  assert.deepEqual(message.to, [{ name: "bea@cumuluscloud.app", email: "bea@cumuluscloud.app" }]);
  const lines = message.body.split("\r\n");
  assert.equal(lines.filter((line) => line.startsWith("ATTENDEE:")).length, 1);
  assert.equal(lines.some((line) => line.startsWith("BEGIN:VALARM")), false);
  assert.ok(lines.includes("SUMMARY:Plan\\; review\\, then\\nATTENDEE:mailto:eve@example.com"));
});

test("a shared recurring event keeps its rule and exceptions, and carries DTSTAMP", () => {
  const event = {
    id: "e2",
    uid: "weekly-1",
    title: "Standup",
    whenLabel: "",
    where: "",
    with: "",
    sort: "2026-11-19T15:00:00.000Z",
    rrule: "FREQ=WEEKLY;COUNT=4",
    exdates: ["2026-11-26T15:00:00.000Z"],
  };
  const now = new Date("2026-11-18T10:00:00.000Z");
  const message = shareRequest(event, { name: "Ada", email: "ada@cumuluscloud.app" }, "bea@cumuluscloud.app", "m2", now);
  const lines = message.body.split("\r\n");
  assert.ok(lines.includes("DTSTAMP:20261118T100000Z"));
  assert.ok(lines.includes("RRULE:FREQ=WEEKLY;COUNT=4"));
  assert.ok(lines.includes("EXDATE:20261126T150000Z"));
  const back = parseInvite(message.body);
  assert.equal(back?.rrule, "FREQ=WEEKLY;COUNT=4");
  assert.deepEqual(back?.exdates, ["2026-11-26T15:00:00.000Z"]);
  // A rule that could carry another line is left out.
  const hostile = shareRequest({ ...event, rrule: "FREQ=DAILY\r\nATTENDEE:mailto:eve@example.com" }, { name: "Ada", email: "ada@cumuluscloud.app" }, "bea@cumuluscloud.app", "m3");
  assert.equal(hostile.body.split("\r\n").some((line) => line.startsWith("RRULE") || line.includes("eve@")), false);
});

test("a shared event's start and text carry no control characters, even from a received invite's lone CR", () => {
  const event = { id: "e4", title: "Tea\u0007\u001b", whenLabel: "", where: "", with: "", sort: "2026-11-19T15:00:00.000Z\rATTENDEE:mailto:eve@example.com" };
  const message = shareRequest(event, { name: "Ada", email: "ada@cumuluscloud.app" }, "bea@cumuluscloud.app", "m4");
  // eslint-disable-next-line no-control-regex
  assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f]/.test(message.body.replace(/\r\n/g, "")), false);
  const lines = message.body.split("\r\n");
  assert.equal(lines.filter((line) => line.startsWith("ATTENDEE")).length, 1);
  assert.ok(lines.includes("SUMMARY:Tea"));
  const plain = shareRequest({ ...event, sort: "2026-11-19T15:00:00.000Z" }, { name: "Ada", email: "ada@cumuluscloud.app" }, "bea@cumuluscloud.app", "m5");
  assert.ok(plain.body.split("\r\n").includes("DTSTART:20261119T150000Z"));
  const allDay = shareRequest({ ...event, sort: "2026-11-19" }, { name: "Ada", email: "ada@cumuluscloud.app" }, "bea@cumuluscloud.app", "m6");
  assert.ok(allDay.body.split("\r\n").includes("DTSTART:20261119"));
});
