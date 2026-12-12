# Account deletion: what the app does, and what an operator does

When someone deletes their mailbox (the account dialog → **Delete mailbox…**), the app waits 7 days, then
hard-deletes every row and blob for it (`src/lib/mail/account-deletion.ts`). This page covers what that
does **not** reach, and who handles it.

## 1. Cumulus ID — the operator, by hand

Cumulus://Mail does not delete the person's **Cumulus ID**. The ID is a separate service shared by every
Cumulus product (Drive, Calendar, …), so deleting a mailbox must not delete the identity behind other
products, and this app has no business calling the ID service's admin APIs. It does not call them.

What the operator does:

1. The deletion shows up as a `deletion_audit` row (no address or id in it — see below).
2. If the person asked for **their whole Cumulus account** to be deleted (not just the mailbox), forward
   the request to whoever operates Cumulus ID, with the date the mailbox was purged. Do not include
   message content or anything from the mailbox: there is none left, and none is needed.
3. To confirm a specific account was deleted when asked (by the person, a regulator or a court), compute
   the HMAC of the mailbox id the same way the app does (`subjectHmac` in `account-deletion.ts`, keyed from
   `MAIL_BLOB_KEY`) and look it up in `cumulus_mail.deletion_audit.subject_hmac`.

Sessions this app holds for the person end with the mailbox: the purge also deletes their row in this app's
own sign-in tables (Better Auth `user`, and by cascade their `session` rows and linked `account` rows with
stored OAuth tokens), so every device is signed out. Signing in again with the same Cumulus ID starts a new,
empty mailbox.

## 2. The Stripe customer — optional, behind a flag

If the mailbox ever paid, Stripe holds a customer record (name, email, payment method fingerprint).

- **`MAIL_DELETE_STRIPE_CUSTOMER=on`** (with billing configured): the purge deletes the Stripe customer
  **first**, before any row, so a Stripe outage aborts the purge with nothing lost and the next scheduler
  tick retries it with the customer id still on file. A customer that is already gone counts as done.
- **Off (the default)**, or billing off: the customer stays in Stripe. Delete it in the Stripe dashboard
  (Customers → the customer → Delete). Stripe keeps payment records it is legally required to keep
  regardless; that is Stripe's obligation, not this app's.

The same switch covers a **Cumulus ID deletion** (the `account.deleted` event, which closes the mailbox but keeps
its mail): with it on, the mailbox's Stripe subscription is cancelled at once, because nobody can sign in to that
mailbox or reach its billing portal any more. A Stripe failure fails the event, and Cumulus ID's retry runs it
again; a subscription already gone counts as done. With it off, cancel the subscription in the Stripe dashboard.

Why a flag: deleting a payment customer is a decision about invoices and refunds that the operator should
make once, deliberately, not a side effect of turning billing on.

## 3. Orphan blobs — the sweeper

The purge finds blobs through the rows that point at them. Bytes with no row (a crash between writing a
blob and its row, or anything left behind by an older bug) are found by the sweeper:

```
DATABASE_URL=… MAIL_STORAGE=s3 MAIL_S3_BUCKET=… MAIL_S3_ENDPOINT=… \
MAIL_S3_ACCESS_KEY_ID=… MAIL_S3_SECRET_ACCESS_KEY=… npm run blobs:sweep            # report only
… npm run blobs:sweep -- --apply                                                   # delete
… npm run blobs:sweep -- --min-age-hours 72                                        # only older ones
```

- **Dry run by default.** It reports counts and sizes per mailbox and deletes nothing until `--apply`.
- A blob younger than a day is never touched: it may belong to a write still in progress.
- The health-check probe blobs are skipped.
- Run it after a batch of deletions, or monthly. It prints no blob contents.

## 4. What survives a deletion

One `deletion_audit` row: when it was asked for, when it was done, and how many rows and blobs were
removed. No content, no address, and the mailbox id only as an HMAC. That is the record that the erasure
happened, which the operator may need to show.

## 5. The other way round: a Cumulus ID is deleted

When Cumulus ID deletes an account it sends the signed `account.deleted` event (`POST /api/cid-events`,
`src/lib/mail/cid-events.ts`). Mail does not purge on it; it **closes** the mailbox for good, in one transaction:

- its addresses stop routing; mail sent to them is refused with `550 5.1.1` (the sender gets a bounce), and
  Cumulus senders see "No Cumulus mailbox for this address";
- Mail's sign-in sessions, IMAP bridge app passwords, the calendar subscription link and attachment share
  links stop working, and its OpenPGP key is no longer published (WKD, in-app key lookup);
- nothing more goes out under its name: scheduled drafts are never released, sent mail not yet delivered is
  left unsent, and queued outside mail is dropped with its sealed copy;
- with `MAIL_DELETE_STRIPE_CUSTOMER=on`, its Stripe subscription is cancelled (section 2).

Stored mail is kept. Removing it is the in-app deletion above, or an operator purge.

If Cumulus ID later gives the same address to a **new** account, Mail never links that account to the closed
mailbox's user (sign-in: `databaseHooks.account.create.before` in `src/lib/auth/server.ts`; events and bearer
calls: `findOrLinkUser` in `cid-events.ts`). Its `account.created` is answered "ignored" and its sign-in fails to
link, so the new owner cannot read the earlier person's mail; giving the address a fresh mailbox needs an operator
purge of the closed one first.

## Region

The US and Russia copies each run their own purge against their own database and storage. A Russian
mailbox's data, its audit row and the sweeper's report all stay in `ru-central1`.

- **US:** the inbound worker's cron (`workers/email`).
- **Russia:** `POST /api/cron/tick` (`src/lib/mail/scheduled-jobs.ts`), so the Yandex timer trigger
  (`docs/deploy/yandex-ru.md`, D4) **must be set up**: without it no Russian mailbox is ever purged.

## When a purge fails

A purge that fails (storage unreachable, Stripe refusing) leaves that mailbox untouched and still marked
for deletion; the next scheduler run tries again. The other mailboxes due in the same run are still
deleted. Each failure is a `mail.deletion.failed` log line with the mailbox's audit HMAC (never its id)
and the error. A line that keeps repeating for the same HMAC means a mailbox is overdue for erasure:
fix the cause (usually storage credentials), and it goes on the next run.
