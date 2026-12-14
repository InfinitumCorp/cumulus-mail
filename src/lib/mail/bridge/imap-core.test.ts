import assert from "node:assert/strict";
import { test } from "node:test";
import { folderUpdates, imapStep, type BridgeFolder, type BridgeMail, type ImapSession } from "./imap-core.ts";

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

test("imap: SEARCH and UID SEARCH match flags, sets, text and dates", () => {
  const list: BridgeFolder[] = [
    {
      name: "INBOX",
      messages: [
        { ...mail(3, true), subject: "Invoice March", from: '"Ann Lee" <ann@example.test>', at: "2026-03-05T23:30:00-02:00" },
        { ...mail(9, false), subject: "Lunch", body: "see the INVOICE attached", at: "2026-04-01T10:00:00Z" },
        { ...mail(12, false), subject: "Привет" },
      ],
    },
  ];
  const session: ImapSession = { authed: true, folder: null };
  const ask = (line: string) => imapStep(session, line, PASSWORD, list);
  assert.deepEqual(ask("a UID SEARCH ALL"), ["a BAD no mailbox selected"]);
  ask("s SELECT INBOX");
  const cases: Array<[string, string]> = [
    ["UID SEARCH ALL", " 3 9 12"],
    ["SEARCH UNSEEN", " 2 3"],
    ["UID SEARCH UNSEEN UID 10:*", " 12"],
    ["SEARCH CHARSET UTF-8 1:2 SEEN", " 1"],
    ["UID SEARCH UNDELETED NOT SEEN", " 9 12"],
    ["UID SEARCH DELETED", ""],
    ['UID SEARCH FROM "ann lee"', " 3"],
    ['UID SEARCH SUBJECT "привет"', " 12"],
    ["UID SEARCH BODY invoice", " 9"],
    ["UID SEARCH TEXT invoice", " 3 9"],
    ["UID SEARCH SINCE 6-Mar-2026 BEFORE 1-Apr-2026", " 3"],
    ['UID SEARCH ON "1-Apr-2026"', " 9"],
    ["UID SEARCH BEFORE 2-Jan-1970", " 12"],
    ["UID SEARCH OR SEEN UNSEEN", " 3 9 12"],
    ['UID SEARCH OR FROM "ann lee" SUBJECT lunch', " 3 9"],
    ["UID SEARCH OR OR UID 3 UID 9 UID 12", " 3 9 12"],
    ["UID SEARCH UNSEEN OR SUBJECT lunch SUBJECT invoice", " 9"],
    ["UID SEARCH (SEEN)", " 3"],
    ["UID SEARCH NOT (UNSEEN SUBJECT lunch)", " 3 12"],
    ["UID SEARCH OR (SEEN SUBJECT invoice) (UNSEEN BODY invoice)", " 3 9"],
    ['UID SEARCH ((SUBJECT "lunch"))', " 9"],
    ['UID SEARCH SUBJECT "("', ""],
    ["UID SEARCH CHARSET UTF-8 (OR (UID 3) (UID 12))", " 3 12"],
  ];
  for (const [command, hits] of cases) {
    assert.deepEqual(ask(`a ${command}`), [`* SEARCH${hits}`, "a OK SEARCH"], command);
  }
  const lists = ["OR", "OR SEEN", "()", "(SEEN", "SEEN)", "(OR SEEN) UNSEEN", "FROM (x)", 'FROM "x"y', "NOT )"];
  const deep = `${"(".repeat(5000)}ALL${")".repeat(5000)}`;
  for (const args of [...lists, deep, "", "FROM", "NOT", "UID x", "SINCE yesterday", 'SUBJECT "open', "SUBJECT {3}", "ALL ".repeat(60)]) {
    assert.deepEqual(ask(`b SEARCH ${args}`), ["b BAD invalid SEARCH arguments"], args);
  }
  assert.deepEqual(ask("c SEARCH CHARSET KOI8-R ALL"), ["c NO [BADCHARSET (US-ASCII UTF-8)] SEARCH"]);
});

test("imap: CHECK, CLOSE and UNSELECT need a mailbox; CLOSE and UNSELECT only deselect", () => {
  const session: ImapSession = { authed: true, folder: null };
  for (const command of ["CHECK", "CLOSE", "UNSELECT", "SEARCH ALL"]) {
    assert.deepEqual(run(session, `a ${command}`), ["a BAD no mailbox selected"], command);
  }
  for (const command of ["CLOSE", "UNSELECT"]) {
    run(session, "s SELECT INBOX");
    assert.deepEqual(run(session, "b CHECK"), ["b OK CHECK"]);
    assert.deepEqual(run(session, `c ${command}`), [`c OK ${command}`]);
    assert.equal(session.folder, null);
  }
});

test("imap: IDLE needs a login, takes only DONE, and is advertised", () => {
  const session: ImapSession = { authed: false, folder: null };
  assert.match(run(session, "a CAPABILITY")[0]!, / IDLE /);
  assert.deepEqual(run(session, "a IDLE"), ["a NO login required"]);
  session.authed = true;
  assert.deepEqual(run(session, "a IDLE now"), ["a BAD invalid IDLE arguments"]);
  assert.deepEqual(run(session, "b IDLE"), ["+ idling"]);
  assert.deepEqual(run(session, "c LOGOUT"), ["b BAD expected DONE"]);
  assert.equal(session.closed, undefined);
  assert.deepEqual(run(session, "d IDLE"), ["+ idling"]);
  assert.deepEqual(run(session, "DONE"), ["d OK IDLE"]);
  assert.equal(session.idle, undefined);
});

test("imap: folderUpdates refuses changes that sequence numbers cannot express", () => {
  const folder = (uidvalidity: number, ...uids: number[]): BridgeFolder => ({ name: "INBOX", uidvalidity, messages: uids.map((uid) => mail(uid, false)) });
  assert.deepEqual(folderUpdates(folder(7, 1, 2, 3, 4), folder(7, 2, 4)), ["* 3 EXPUNGE", "* 1 EXPUNGE"]);
  assert.deepEqual(folderUpdates(folder(7, 1), folder(7, 1)), []);
  assert.equal(folderUpdates(folder(7, 1), folder(8, 1)), null);
  assert.equal(folderUpdates(folder(7, 2, 5), folder(7, 2, 3, 5)), null);
});

test("LIST matches the reference and pattern, shows special-use flags, and LSUB answers as LSUB", () => {
  const session: ImapSession = { authed: false, folder: null };
  const folders: BridgeFolder[] = ["INBOX", "Sent", "Drafts", "Archive", "Trash"].map((name) => ({ name, messages: [] }));
  const run = (line: string) => imapStep(session, line, "secret-pass", folders);
  assert.deepEqual(run('a LIST "" "*"'), ["a NO login required"]);
  run("b LOGIN bridge secret-pass");

  assert.deepEqual(run('c LIST "" "*"'), [
    '* LIST () "/" "INBOX"',
    '* LIST (\\Sent) "/" "Sent"',
    '* LIST (\\Drafts) "/" "Drafts"',
    '* LIST (\\Archive) "/" "Archive"',
    '* LIST (\\Trash) "/" "Trash"',
    "c OK LIST",
  ]);
  assert.deepEqual(run('d LIST "" ""'), ['* LIST (\\Noselect) "/" ""', "d OK LIST"]);
  assert.deepEqual(run('e LIST "" inbox'), ['* LIST () "/" "INBOX"', "e OK LIST"]);
  assert.deepEqual(run("f LIST Se %"), ['* LIST (\\Sent) "/" "Sent"', "f OK LIST"]);
  assert.deepEqual(run('g LIST "" "*a*"'), ['* LIST (\\Drafts) "/" "Drafts"', '* LIST (\\Archive) "/" "Archive"', '* LIST (\\Trash) "/" "Trash"', "g OK LIST"]);
  assert.deepEqual(run('h LIST "" "Spam"'), ["h OK LIST"]);
  assert.deepEqual(run('i LSUB "" "S*"'), ['* LSUB () "/" "Sent"', "i OK LSUB"]);
  for (const bad of ["j LIST", 'j LIST ""', 'j LIST "" "*" extra', 'j LIST "" "open']) {
    assert.deepEqual(run(bad), ["j BAD invalid LIST arguments"], bad);
  }
  // Many wildcards are matched in one pass: no backtracking.
  assert.deepEqual(run(`k LIST "" "${"*%".repeat(5000)}z"`), ["k OK LIST"]);
  assert.match(run("l CAPABILITY")[0]!, / SPECIAL-USE/);
});

test("LIST % stops at the hierarchy delimiter, * does not", () => {
  const session: ImapSession = { authed: true, folder: null };
  const folders: BridgeFolder[] = [{ name: "Work", messages: [] }, { name: "Work/2026", messages: [] }];
  const names = (pattern: string) => imapStep(session, `a LIST "" "${pattern}"`, "secret-pass", folders).slice(0, -1);
  assert.deepEqual(names("%"), ['* LIST () "/" "Work"']);
  assert.deepEqual(names("*"), ['* LIST () "/" "Work"', '* LIST () "/" "Work/2026"']);
  assert.deepEqual(names("Work/%"), ['* LIST () "/" "Work/2026"']);
});
