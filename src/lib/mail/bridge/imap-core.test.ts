import assert from "node:assert/strict";
import { test } from "node:test";
import { imapStep, type BridgeFolder, type BridgeMail, type ImapSession } from "./imap-core.ts";

const PASSWORD = 'pa ss"wo\\rd';

const mail = (uid: number, seen: boolean): BridgeMail => ({ uid, subject: "s", from: "a@example.test", to: "b@example.test", body: "x", seen, bytes: 1 });

const folders = (): BridgeFolder[] => [
  { name: "INBOX", messages: [mail(2, true), mail(5, false)], uidvalidity: 77, uidnext: 9 },
  { name: "Sent", messages: [] },
];

const run = (session: ImapSession, line: string) => imapStep(session, line, PASSWORD, folders());

test("imap: LOGIN takes quoted strings with escapes, and refuses malformed arguments", () => {
  const session: ImapSession = { authed: false, folder: null };
  for (const args of ["", "bridge", 'bridge "unterminated', 'bridge "bad \\x escape"', 'bridge "a"b', "bridge one two", "bridge {9}"]) {
    assert.deepEqual(run(session, `a LOGIN ${args}`), ["a BAD invalid LOGIN arguments"], args);
  }
  assert.deepEqual(run(session, 'a LOGIN bridge "pa ss"'), ["a NO LOGIN"]);
  assert.equal(session.authed, false);
  assert.deepEqual(run(session, 'a LOGIN "my user" "pa ss\\"wo\\\\rd"\r'), ["a OK LOGIN"]);
});

test("imap: STATUS answers the asked items without selecting the mailbox", () => {
  const session: ImapSession = { authed: false, folder: null };
  assert.deepEqual(run(session, "a STATUS INBOX (MESSAGES)"), ["a NO login required"]);
  session.authed = true;
  session.folder = "Sent";
  assert.deepEqual(run(session, 'a STATUS "inbox" (messages UNSEEN UIDNEXT UIDVALIDITY RECENT)'), [
    '* STATUS "INBOX" (MESSAGES 2 UNSEEN 1 UIDNEXT 9 UIDVALIDITY 77 RECENT 0)',
    "a OK STATUS",
  ]);
  assert.equal(session.folder, "Sent");
  assert.deepEqual(run(session, "a STATUS Sent (UIDNEXT MESSAGES)")[0], '* STATUS "Sent" (UIDNEXT 1 MESSAGES 0)');
  for (const args of ["INBOX", "INBOX ()", "INBOX MESSAGES", "INBOX (SIZE)", "INBOX (MESSAGES) x", '"INBOX (MESSAGES)']) {
    assert.deepEqual(run(session, `a STATUS ${args}`), ["a BAD invalid STATUS arguments"], args);
  }
  assert.deepEqual(run(session, "a STATUS Nope (MESSAGES)"), ["a NO no such mailbox"]);
});

test("imap: SELECT reports UIDNEXT, never at or below a listed UID", () => {
  const session: ImapSession = { authed: true, folder: null };
  assert.deepEqual(run(session, 'a SELECT "INBOX"'), [
    "* 2 EXISTS",
    "* OK [UIDVALIDITY 77]",
    "* OK [UIDNEXT 9]",
    "* 0 RECENT",
    "* FLAGS (\\Seen)",
    "a OK [READ-ONLY] SELECT",
  ]);
  const stale: BridgeFolder[] = [{ name: "INBOX", messages: [mail(12, true)], uidnext: 3 }];
  assert.ok(imapStep(session, "a EXAMINE INBOX", PASSWORD, stale).includes("* OK [UIDNEXT 13]"));
  assert.deepEqual(run(session, "a SELECT INBOX extra"), ["a BAD invalid SELECT arguments"]);
});
