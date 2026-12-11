import assert from "node:assert/strict";
import { test } from "node:test";
import { BILLING_OFF, billingNotice, type BillingStatus } from "./billing-status.ts";

const subscribed = (over: Partial<BillingStatus> = {}): BillingStatus => ({
  enabled: true,
  subscribed: true,
  hasCustomer: true,
  planStatus: "active",
  renewsAt: null,
  ...over,
});

test("billingNotice: nothing when billing is off or there is no subscription", () => {
  assert.equal(billingNotice(BILLING_OFF), null);
  assert.equal(billingNotice(subscribed({ subscribed: false, planStatus: "past_due" })), null);
  assert.equal(billingNotice(subscribed({ enabled: false, renewsAt: "2027-01-15T00:00:00.000Z" })), null);
});

test("billingNotice: a failed payment is urgent, whatever the renewal date", () => {
  const notice = billingNotice(subscribed({ planStatus: "past_due", renewsAt: "2027-01-15T00:00:00.000Z" }));
  assert.equal(notice?.urgent, true);
  assert.match(notice!.text, /Payment failed/);
});

test("billingNotice: the renewal date is shown in UTC", () => {
  assert.deepEqual(billingNotice(subscribed({ renewsAt: "2027-01-15T23:30:00.000Z" })), {
    text: "Renews Jan 15, 2027.",
    urgent: false,
  });
  assert.equal(billingNotice(subscribed()), null);
});

test("billingNotice: a renewal time that does not parse says nothing (never 'Invalid Date')", () => {
  assert.equal(billingNotice(subscribed({ renewsAt: "not a date" })), null);
});
