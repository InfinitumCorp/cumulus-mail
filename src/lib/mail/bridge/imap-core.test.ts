import assert from "node:assert/strict";
import test from "node:test";
import { imapStep, MAX_LOGIN_FAILURES, type BridgeFolder, type BridgeMail, type ImapSession } from "./imap-core.ts";

const PASS = "secret-pass";
const mail = (uid: number, seen: boolean): BridgeMail => ({ uid, subject: `m${uid}`, from: "a@x.test", to: "b@x.test", body: "hi", seen, bytes: 2 });

test("LOGIN: too many wrong passwords hang up the connection, and nothing is answered after that", () => {
  const session: ImapSession = { authed: false, folder: null };
  for (let i = 1; i < MAX_LOGIN_FAILURES; i += 1) {
    assert.deepEqual(imapStep(session, `a${i} LOGIN bridge wrong`, PASS, []), [`a${i} NO LOGIN`]);
    assert.equal(session.closed, undefined);
  }
  const last = imapStep(session, "z LOGIN bridge wrong", PASS, []);
  assert.deepEqual(last, ["z NO LOGIN", "* BYE too many failed logins"]);
  assert.equal(session.closed, true);
  // Even the right password is ignored once the session is closed.
  assert.deepEqual(imapStep(session, "y LOGIN bridge secret-pass", PASS, []), []);
  assert.equal(session.authed, false);
});

test("LOGIN: a correct password resets the failure count", () => {
  const session: ImapSession = { authed: false, folder: null };
  imapStep(session, "a LOGIN bridge wrong", PASS, []);
  imapStep(session, "b LOGIN bridge wrong", PASS, []);
  assert.equal(imapStep(session, "c LOGIN bridge secret-pass", PASS, []).at(-1), "c OK LOGIN");
  assert.equal(session.failures, 0);
});

test("LOGOUT marks the session closed so the bridge hangs up", () => {
  const session: ImapSession = { authed: true, folder: null };
  assert.deepEqual(imapStep(session, "a LOGOUT", PASS, []), ["* BYE", "a OK LOGOUT"]);
  assert.equal(session.closed, true);
  assert.deepEqual(imapStep(session, "b NOOP", PASS, []), []);
});

test("SELECT reports the folder's own UIDVALIDITY and UIDNEXT; a failed SELECT deselects", () => {
  const folders: BridgeFolder[] = [
    { name: "INBOX", uidValidity: 1702000000, messages: [mail(3, true), mail(9, false)] },
    { name: "Archive", messages: [] },
  ];
  const session: ImapSession = { authed: true, folder: null };
  const inbox = imapStep(session, "a SELECT inbox", PASS, folders);
  assert.ok(inbox.includes("* 2 EXISTS"));
  assert.ok(inbox.includes("* OK [UIDVALIDITY 1702000000]"));
  assert.ok(inbox.includes("* OK [UIDNEXT 10]"));
  assert.equal(inbox.at(-1), "a OK [READ-ONLY] SELECT");
  const archive = imapStep(session, "b EXAMINE Archive", PASS, folders);
  assert.ok(archive.includes("* OK [UIDVALIDITY 1]"), "no numbering yet reports 1");
  assert.ok(archive.includes("* OK [UIDNEXT 1]"));
  assert.deepEqual(imapStep(session, "c SELECT Nope", PASS, folders), ["c NO no such mailbox"]);
  assert.equal(session.folder, null);
  assert.deepEqual(imapStep(session, "d FETCH 1 (FLAGS)", PASS, folders), ["d BAD no mailbox selected"], "no folder selected");
});

test("SELECT ignores a bogus uidValidity", () => {
  const session: ImapSession = { authed: true, folder: null };
  const lines = imapStep(session, "a SELECT INBOX", PASS, [{ name: "INBOX", uidValidity: -5, messages: [] }]);
  assert.ok(lines.includes("* OK [UIDVALIDITY 1]"));
});

test("STATUS answers the asked items in order, refuses unknown items and needs a login", () => {
  const folders: BridgeFolder[] = [{ name: "INBOX", uidValidity: 42, messages: [mail(1, true), mail(5, false), mail(6, false)] }];
  assert.deepEqual(imapStep({ authed: false, folder: null }, "a STATUS INBOX (MESSAGES)", PASS, folders), ["a NO login required"]);
  const session: ImapSession = { authed: true, folder: null };
  assert.deepEqual(imapStep(session, 'b STATUS "INBOX" (UNSEEN MESSAGES UIDNEXT UIDVALIDITY RECENT)', PASS, folders), [
    '* STATUS "INBOX" (UNSEEN 2 MESSAGES 3 UIDNEXT 7 UIDVALIDITY 42 RECENT 0)',
    "b OK STATUS",
  ]);
  assert.deepEqual(imapStep(session, "c STATUS INBOX (HIGHESTMODSEQ)", PASS, folders), ["c BAD STATUS"]);
  assert.deepEqual(imapStep(session, "d STATUS INBOX ()", PASS, folders), ["d BAD STATUS"]);
  assert.deepEqual(imapStep(session, "e STATUS INBOX", PASS, folders), ["e BAD STATUS"]);
  assert.deepEqual(imapStep(session, "f STATUS Spam (MESSAGES)", PASS, folders), ["f NO no such mailbox"]);
  assert.equal(session.folder, null, "STATUS does not select");
});

test("LIST shows RFC 6154 special-use flags and drops anything else", () => {
  const session: ImapSession = { authed: false, folder: null };
  imapStep(session, "a LOGIN bridge secret-pass", PASS, []);
  const folders: BridgeFolder[] = [
    { name: "INBOX", messages: [] },
    { name: "Sent", messages: [], specialUse: "\\Sent" },
    { name: "Junk", messages: [], specialUse: "\\Junk" },
    { name: "Odd", messages: [], specialUse: "\\Sent) \"/\" \"Evil" },
  ];
  assert.deepEqual(imapStep(session, 'b LIST "" "*"', PASS, folders), [
    '* LIST () "/" "INBOX"',
    '* LIST (\\Sent) "/" "Sent"',
    '* LIST (\\Junk) "/" "Junk"',
    '* LIST () "/" "Odd"',
    "b OK LIST",
  ]);
});

test("UID sub-commands: SEARCH answers, STORE is refused, junk is BAD, none are treated as FETCH", () => {
  const folders: BridgeFolder[] = [{ name: "INBOX", messages: [mail(3, true), mail(9, false), mail(12, false)] }];
  const session: ImapSession = { authed: true, folder: null };
  imapStep(session, "s SELECT INBOX", PASS, folders);
  assert.deepEqual(imapStep(session, "a UID SEARCH ALL", PASS, folders), ["* SEARCH 3 9 12", "a OK SEARCH"]);
  assert.deepEqual(imapStep(session, "b UID SEARCH UNSEEN UID 10:*", PASS, folders), ["* SEARCH 12", "b OK SEARCH"]);
  assert.deepEqual(imapStep(session, "c SEARCH UNSEEN", PASS, folders), ["* SEARCH 2 3", "c OK SEARCH"]);
  assert.deepEqual(imapStep(session, "d SEARCH CHARSET UTF-8 1:2 SEEN", PASS, folders), ["* SEARCH 1", "d OK SEARCH"]);
  assert.deepEqual(imapStep(session, "e SEARCH FROM evil", PASS, folders), ["e BAD SEARCH"]);
  assert.deepEqual(imapStep(session, "f UID STORE 3 +FLAGS (\\Seen)", PASS, folders), ["f NO [CANNOT] read-only bridge"]);
  assert.deepEqual(imapStep(session, "g UID BOGUS 1", PASS, folders), ["g BAD UID"]);
  assert.deepEqual(imapStep(session, "h UID", PASS, folders), ["h BAD UID"]);
  assert.equal(imapStep(session, "i UID FETCH 9 (BODY[])", PASS, folders).at(-1), "i OK FETCH");
});

test("CHECK, CLOSE and UNSELECT need a selected mailbox; CLOSE/UNSELECT deselect without expunging", () => {
  const folders: BridgeFolder[] = [{ name: "INBOX", messages: [mail(1, false)] }];
  const session: ImapSession = { authed: true, folder: null };
  assert.deepEqual(imapStep(session, "a CLOSE", PASS, folders), ["a BAD no mailbox selected"]);
  assert.deepEqual(imapStep(session, "b SEARCH ALL", PASS, folders), ["b BAD no mailbox selected"]);
  imapStep(session, "s SELECT INBOX", PASS, folders);
  assert.deepEqual(imapStep(session, "c CHECK", PASS, folders), ["c OK CHECK"]);
  assert.deepEqual(imapStep(session, "d UNSELECT", PASS, folders), ["d OK UNSELECT"]);
  assert.equal(session.folder, null);
  imapStep(session, "s SELECT INBOX", PASS, folders);
  assert.deepEqual(imapStep(session, "e CLOSE", PASS, folders), ["e OK CLOSE"]);
  assert.equal(session.folder, null);
  assert.equal(folders[0]!.messages.length, 1);
});
