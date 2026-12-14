import assert from "node:assert/strict";
import { test } from "node:test";
import { folderUpdates, imapStep, parseFetchItems, type BridgeFolder, type BridgeMail, type ImapSession } from "./imap-core.ts";
import { wireData } from "./wire.ts";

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
    "* OK [PERMANENTFLAGS ()] no flags can be changed",
    "* OK [UNSEEN 2]",
    "a OK [READ-ONLY] SELECT",
  ]);
  const stale: BridgeFolder[] = [{ name: "INBOX", messages: [mail(12, true)], uidnext: 3 }];
  assert.ok(imapStep(session, "a EXAMINE INBOX", PASSWORD, stale).includes("* OK [UIDNEXT 13]"));
  assert.deepEqual(run(session, "a SELECT INBOX extra"), ["a BAD invalid SELECT arguments"]);
});

test("imap: SELECT leaves out UNSEEN when all is read; a failed SELECT or EXAMINE deselects", () => {
  const session: ImapSession = { authed: true, folder: null };
  const read: BridgeFolder[] = [{ name: "INBOX", messages: [mail(1, true)] }];
  const selected = imapStep(session, "a SELECT INBOX", PASSWORD, read);
  assert.ok(selected.includes("* OK [PERMANENTFLAGS ()] no flags can be changed"));
  assert.ok(!selected.some((line) => line.includes("[UNSEEN")));
  for (const command of ["SELECT", "EXAMINE"]) {
    run(session, "s SELECT INBOX");
    assert.deepEqual(run(session, `a ${command} Nope`), ["a NO no such mailbox"]);
    assert.equal(session.folder, null);
    assert.deepEqual(run(session, "a FETCH 1 (UID)"), ["a BAD no mailbox selected"]);
  }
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

test("imap: Cc is served in the header and ENVELOPE; SEARCH takes the remaining RFC 3501 keys", () => {
  const list: BridgeFolder[] = [
    {
      name: "INBOX",
      messages: [
        { ...mail(1, true), cc: '"Carl Roe" <carl@example.test>', at: "2026-03-05T10:00:00Z" },
        { ...mail(2, false), body: "x".repeat(500) },
      ],
    },
  ];
  const session: ImapSession = { authed: true, folder: "INBOX" };
  const ask = (line: string) => imapStep(session, line, PASSWORD, list);
  assert.match(ask("a FETCH 1 (BODY.PEEK[HEADER.FIELDS (CC)])").join("\n"), /Cc: "Carl Roe" <carl@example\.test>\r\n/);
  assert.ok(ask("a FETCH 1 (ENVELOPE)")[0]!.includes('(("Carl Roe" NIL "carl" "example.test")) NIL NIL NIL)'));
  assert.doesNotMatch(ask("a FETCH 2 (BODY.PEEK[HEADER])").join("\n"), /Cc:/);
  const cases: Array<[string, string]> = [
    ['CC "carl roe"', " 1"],
    ['CC ""', " 1"],
    ["BCC carl", ""],
    ['HEADER cc ""', " 1"],
    ["HEADER Subject S", " 1 2"],
    ['HEADER Message-ID ""', ""],
    ['OR HEADER From nobody HEADER Cc "CARL@"', " 1"],
    ["LARGER 400", " 2"],
    ["SMALLER 400", " 1"],
    ["SENTSINCE 1-Jan-1970", " 1"],
    ["SENTON 5-Mar-2026", " 1"],
    ["SENTBEFORE 5-Mar-2026", ""],
    ["BEFORE 5-Mar-2026", " 2"],
    ["KEYWORD $Junk", ""],
    ["UNKEYWORD $Junk", " 1 2"],
  ];
  for (const [criteria, hits] of cases) {
    assert.deepEqual(ask(`a SEARCH ${criteria}`), [`* SEARCH${hits}`, "a OK SEARCH"], criteria);
  }
  // The size keys agree with RFC822.SIZE to the octet.
  const size = Number(/RFC822\.SIZE (\d+)/.exec(ask("a FETCH 1 (RFC822.SIZE)")[0]!)![1]);
  assert.deepEqual(ask(`a SEARCH LARGER ${size - 1} SMALLER ${size + 1}`)[0], "* SEARCH 1");
  for (const bad of ["HEADER", "HEADER Cc", "HEADER Cc (x)", "LARGER x", "SMALLER -1", "SENTON today", "KEYWORD", "SENTUID 1"]) {
    assert.deepEqual(ask(`b SEARCH ${bad}`), ["b BAD invalid SEARCH arguments"], bad);
  }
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

/** The octets of a one-literal FETCH reply, as the socket would send them. */
function literalOctets(lines: string[]): Buffer {
  const size = Number(/\{(\d+)\}$/.exec(lines[0]!)![1]);
  const wire = Buffer.from(wireData(lines[1]!));
  assert.equal(wire.subarray(size).toString(), ")", lines[0]);
  return wire.subarray(0, size);
}

test("imap: partial FETCH pieces add up to the message, octet for octet", () => {
  // A BOM, two-, three- and four-octet characters, so that pieces cut through all of them.
  const list: BridgeFolder[] = [{ name: "INBOX", messages: [{ ...mail(4, true), subject: "Привет", body: "﻿a é € 😀\nend 😀" }] }];
  const session: ImapSession = { authed: true, folder: "INBOX" };
  const ask = (items: string) => imapStep(session, `a UID FETCH 4 (${items})`, PASSWORD, list);
  for (const section of ["", "TEXT"]) {
    const whole = literalOctets(ask(`BODY[${section}]`));
    for (let size = 1; size <= 7; size += 1) {
      const pieces: Buffer[] = [];
      for (let start = 0; start < whole.length; start += size) {
        const lines = ask(`BODY.PEEK[${section}]<${start}.${size}>`);
        assert.ok(lines[0]!.includes(` BODY[${section}]<${start}> {`), lines[0]);
        const piece = literalOctets(lines);
        assert.equal(piece.length, Math.min(size, whole.length - start));
        pieces.push(piece);
      }
      assert.deepEqual(Buffer.concat(pieces), whole, `${section} in pieces of ${size}`);
    }
    assert.equal(literalOctets(ask(`BODY[${section}]<${whole.length}.10>`)).length, 0);
    assert.deepEqual(literalOctets(ask(`BODY[${section}]<0.9999999999>`)), whole);
  }
});

test("imap: partial FETCH answers each range, and refuses malformed or too many", () => {
  const list: BridgeFolder[] = [{ name: "INBOX", messages: [{ ...mail(4, true), body: "hello" }] }];
  const session: ImapSession = { authed: true, folder: "INBOX" };
  const ask = (items: string) => imapStep(session, `a FETCH 1 (${items})`, PASSWORD, list);
  assert.deepEqual(ask("BODY[TEXT]<0.2> BODY[TEXT]<2.3>"), ["* 1 FETCH (UID 4 BODY[TEXT]<0> {2}", "he BODY[TEXT]<2> {3}", "llo)", "a OK FETCH"]);
  for (const bad of ["<>", "<0>", "<0.0>", "<0.01>", "<-1.5>", "<1.5", "<a.b>", "<0.12345678901>"]) {
    assert.deepEqual(ask(`BODY[]${bad}`), ["a BAD invalid FETCH arguments"], bad);
  }
  assert.deepEqual(ask("RFC822<0.5>"), ["a BAD invalid FETCH arguments"]);
  const ranges = (count: number) => Array.from({ length: count }, (_, i) => `BODY[]<${i}.1>`).join(" ");
  assert.equal(ask(ranges(10)).at(-1), "a OK FETCH");
  assert.deepEqual(ask(ranges(11)), ["a BAD invalid FETCH arguments"]);
});

test("imap: a lone surrogate in mail text is replaced, never sent as a raw byte", () => {
  const list: BridgeFolder[] = [{ name: "INBOX", messages: [{ ...mail(4, true), body: "a\udc80b\ud800" }] }];
  const lines = imapStep({ authed: true, folder: "INBOX" }, "a FETCH 1 (BODY[TEXT])", PASSWORD, list);
  assert.deepEqual(literalOctets(lines), Buffer.from("a�b�"));
});

test("FETCH serves part 1 by number and declares the text as UTF-8 MIME", () => {
  const body = "Привет\nмир";
  const folders = [{ name: "INBOX", messages: [{ uid: 7, subject: "s", from: "a@b.c", to: "d@e.f", body, seen: false, bytes: 1 }] }];
  const session = { authed: true, folder: "INBOX" };
  const fetch = (items: string) => imapStep(session, `a FETCH 1 ${items}`, "password1", folders).join("\r\n");
  const text = "Привет\r\nмир";
  const octets = Buffer.byteLength(text);
  const mime = "MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n";

  assert.equal(fetch("BODY.PEEK[1]"), `* 1 FETCH (UID 7 BODY[1] {${octets}}\r\n${text})\r\na OK FETCH`);
  assert.equal(fetch("BODY[1]<0.12>"), `* 1 FETCH (UID 7 BODY[1]<0> {12}\r\nПривет)\r\na OK FETCH`);
  assert.equal(fetch("BODY.PEEK[1.MIME]"), `* 1 FETCH (UID 7 BODY[1.MIME] {${mime.length}}\r\n${mime})\r\na OK FETCH`);
  assert.ok(fetch("BODY.PEEK[]").includes(`Subject: s\r\n${mime}${text})`));
  assert.ok(fetch("BODY.PEEK[HEADER.FIELDS (CONTENT-TYPE)]").includes("Content-Type: text/plain; charset=UTF-8\r\n\r\n)"));
  // There is no other part to ask for.
  for (const missing of ["BODY[2]", "BODY[0]", "BODY[1.1]", "BODY[1.TEXT]"]) {
    assert.equal(fetch(missing), "a BAD invalid FETCH arguments", missing);
  }
});

test("non-ASCII header text is served as folded encoded-words, addresses untouched, SEARCH stays decoded", () => {
  const subject = "Отчёт за декабрь 📎 ".repeat(8).trim();
  const mail = {
    uid: 1,
    seen: false,
    from: '"Жанна, \\"Ж\\" Орлова" <zhanna@example.org>',
    to: "Ada <ada@example.org>, Лев <lev@example.org>, team@example.org",
    cc: "=?utf-8?q?boss?= <eve@example.org>",
    subject,
    body: "Привет",
  };
  const folders = [{ name: "INBOX", messages: [{ ...mail, bytes: 1 }] }];
  const session = { authed: true, folder: "INBOX" };
  const run = (line: string) => imapStep(session, line, "password1", folders).join("\r\n");
  const reply = run("a FETCH 1 (BODY.PEEK[HEADER])");
  const header = reply.slice(reply.indexOf("From:"), reply.indexOf("\r\n\r\n"));
  assert.match(header, /^[\x20-\x7e\r\n]+$/);
  for (const line of header.split("\r\n")) assert.ok(line.length <= 76, line);

  const decode = (value: string) =>
    value
      .replace(/\?=\r\n =\?/g, "?==?")
      .replace(/\r\n /g, " ")
      .replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_all, data: string) => Buffer.from(data, "base64").toString("utf8"));
  const unfolded = decode(header);
  assert.ok(unfolded.includes(`Subject: ${subject}\r\n`), unfolded);
  assert.ok(unfolded.includes('From: Жанна, "Ж" Орлова <zhanna@example.org>\r\n'), unfolded);
  assert.ok(unfolded.includes("To: Ada <ada@example.org>, Лев <lev@example.org>, team@example.org\r\n"), unfolded);
  // A name that only looks like an encoded-word is shown as written, not decoded into another name.
  assert.ok(unfolded.includes("Cc: =?utf-8?q?boss?= <eve@example.org>\r\n"), unfolded);
  assert.ok(!header.includes("=?utf-8?q?boss?="), header);

  // ENVELOPE must show the same literal text, and leave the address itself alone.
  const envelope = run("a FETCH 1 (ENVELOPE)");
  assert.ok(!envelope.includes("=?utf-8?q?boss?="), envelope);
  assert.ok(envelope.includes(`"=?UTF-8?B?${Buffer.from("=?utf-8?q?boss?=").toString("base64")}?=" NIL "eve" "example.org"`), envelope);

  for (const criteria of ['SUBJECT "декабрь"', 'TEXT "Орлова"', 'HEADER Subject "Отчёт"', 'TEXT "Привет"']) {
    assert.ok(run(`a SEARCH CHARSET UTF-8 ${criteria}`).includes("* SEARCH 1"), criteria);
  }
});

test("imap: SUBSCRIBE is accepted for a served folder; UNSUBSCRIBE is refused, not BAD", () => {
  const session: ImapSession = { authed: false, folder: null };
  assert.deepEqual(run(session, "a SUBSCRIBE INBOX"), ["a NO login required"]);
  session.authed = true;
  assert.deepEqual(run(session, 'b SUBSCRIBE "inbox"'), ["b OK SUBSCRIBE"]);
  assert.deepEqual(run(session, "c SUBSCRIBE Nowhere"), ["c NO no such mailbox"]);
  assert.deepEqual(run(session, "d UNSUBSCRIBE INBOX"), ["d NO [CANNOT] every folder stays subscribed"]);
  assert.deepEqual(run(session, "e UNSUBSCRIBE Nowhere"), ["e NO no such mailbox"]);
  for (const bad of ["SUBSCRIBE", "UNSUBSCRIBE", "SUBSCRIBE INBOX extra"]) {
    assert.match(run(session, `f ${bad}`)[0]!, /^f BAD invalid /, bad);
  }
});

test("imap: AUTHENTICATE gets NO before and after login, and never logs in", () => {
  const session: ImapSession = { authed: false, folder: null };
  assert.deepEqual(run(session, "a AUTHENTICATE PLAIN"), ["a NO [CANNOT] use LOGIN"]);
  assert.deepEqual(run(session, "b AUTHENTICATE PLAIN AHVzZXIAc2VjcmV0"), ["b NO [CANNOT] use LOGIN"]);
  assert.equal(session.authed, false);
  assert.doesNotMatch(run(session, "c CAPABILITY")[0]!, /AUTH=/);
});

test("imap: HEADER.FIELDS takes quoted field names and still refuses odd ones", () => {
  const items = parseFetchItems('BODY.PEEK[HEADER.FIELDS ("From" Subject)]');
  assert.equal(items?.[0]?.kind === "literal" && items[0].name, "BODY[HEADER.FIELDS (FROM SUBJECT)]");
  for (const bad of ['BODY[HEADER.FIELDS ("")]', 'BODY[HEADER.FIELDS ("From)]', 'BODY[HEADER.FIELDS ("Fr om")]', 'BODY[HEADER.FIELDS ("a"b")]']) {
    assert.equal(parseFetchItems(bad), null, bad);
  }
});
