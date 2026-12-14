import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { shareRequest } from "./calendar-share.ts";
import { assertLoopback, imapStep, type ImapSession } from "./bridge/imap-core.ts";
import { authorizeUrl, importConfigured, importState, messagesFromGmail, messagesFromGraph, readImportState } from "./easy-switch.ts";
import { keyUrl, lookupDirectoryKey, publishDirectoryKey } from "./id-directory.ts";
import { openOffline, sealOffline } from "./offline-store.ts";
import { listedDomain, parseFeed, resetFeedCache } from "./spam-feed.ts";
import { SEED_MESSAGES } from "./model.ts";

test("the identity directory publishes and reads a public key, and ignores anything else", async () => {
  assert.equal(keyUrl("Ada@Example.com", { CID_KEYS_URL: "https://id.example/keys" }), "https://id.example/keys/ada%40example.com");
  const stored = new Map<string, string>();
  const fetcher: typeof fetch = async (url, init) => {
    const href = String(url);
    if (init?.method === "PUT") {
      stored.set(href, String(init.body));
      return new Response(null, { status: 204 });
    }
    const body = stored.get(href);
    return body ? new Response(body) : new Response("no", { status: 404 });
  };
  const key = "-----BEGIN PGP PUBLIC KEY BLOCK-----\nabc\n-----END PGP PUBLIC KEY BLOCK-----";
  assert.equal(await publishDirectoryKey("ada@example.com", key, "token", fetcher, { CID_KEYS_URL: "https://id.example/keys" }), true);
  assert.equal(await lookupDirectoryKey("ada@example.com", fetcher, { CID_KEYS_URL: "https://id.example/keys" }), key);
  assert.equal(await lookupDirectoryKey("missing@example.com", fetcher, { CID_KEYS_URL: "https://id.example/keys" }), null);
});

test("a free feed list matches a listed domain and ignores comments", () => {
  resetFeedCache();
  const domains = parseFeed("# comment\n127.0.0.1 bad.example\nphish.test\n");
  assert.equal(listedDomain(domains, "a@bad.example"), true);
  assert.equal(listedDomain(domains, "a@news.phish.test"), true);
  assert.equal(listedDomain(domains, "a@fine.example"), false);
});

test("easy switch state is signed and Gmail and Graph rows become messages", () => {
  const state = importState("google", "tenant-ada", "secret", 1_000);
  assert.deepEqual(readImportState(state, "secret", 1_000), { provider: "google", tenantId: "tenant-ada" });
  assert.equal(readImportState(state, "other", 1_000), null);
  // The MAC is not an HMAC under the raw secret.
  const [p0, p1, p2, mac] = state.split(".");
  assert.notEqual(mac, createHmac("sha256", "secret").update(`${p0}.${p1}.${p2}`).digest("base64url"));
  assert.equal(readImportState(state, "secret", 2_000_000), null);
  const url = authorizeUrl("google", "mail.example", state, { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "sec" });
  assert.equal(url.includes("accounts.google.com"), true);
  assert.equal(url.includes("client_secret"), false);
  const [mail] = messagesFromGmail([{ id: "abc", payload: { headers: [{ name: "From", value: "Ada <ada@example.com>" }, { name: "Subject", value: "Hi" }, { name: "Date", value: "Tue, 10 Nov 2026 12:00:00 +0000" }], body: { data: Buffer.from("Hello").toString("base64url") } } }]);
  assert.equal(mail?.subject, "Hi");
  assert.equal(mail?.body, "Hello");
  const [graph] = messagesFromGraph([{ id: "g1", subject: "Outlook", bodyPreview: "Preview", from: { emailAddress: { address: "a@outlook.com" } }, receivedDateTime: "2026-11-10T12:00:00Z" }]);
  assert.equal(graph?.subject, "Outlook");
});

test("the local bridge refuses other interfaces and answers a read-only IMAP session", () => {
  assert.throws(() => assertLoopback("0.0.0.0"), /127\.0\.0\.1/);
  assert.doesNotThrow(() => assertLoopback("127.0.0.1"));
  const session: ImapSession = { authed: false, folder: null };
  const folders = [{ name: "INBOX", messages: [{ uid: 1, subject: "Hi", from: "a@example.com", to: "b@example.com", body: "Hello", seen: false, bytes: 5 }] }];
  assert.equal(imapStep(session, "a1 LOGIN bridge wrong", "secret-pass", folders).join("\n").includes("NO"), true);
  assert.equal(imapStep(session, "a2 LOGIN bridge secret-pass", "secret-pass", folders).at(-1), "a2 OK LOGIN");
  assert.equal(session.authed, true);
  assert.match(imapStep(session, "a3 LIST \"\" \"*\"", "secret-pass", folders).join("\n"), /INBOX/);
  assert.match(imapStep(session, "a4 SELECT INBOX", "secret-pass", folders).join("\n"), /READ-ONLY/);
  assert.match(imapStep(session, "a5 STORE 1 +FLAGS \\Seen", "secret-pass", folders).join("\n"), /read-only/);

  // A literal counts octets: Cyrillic text is two bytes a letter, and the client must read exactly that.
  const cyrillic = [{ name: "INBOX", messages: [{ uid: 7, subject: "Привет", from: "a@example.com", to: "b@example.com", body: "Тело письма", seen: true, bytes: 0 }] }];
  const ru: ImapSession = { authed: true, folder: "INBOX" };
  const fetched = imapStep(ru, "a6 UID FETCH 7 (BODY[])", "secret-pass", cyrillic);
  const size = Number(/\{(\d+)\}/.exec(fetched[0]!)?.[1]);
  const literal = fetched[1]!.slice(0, -1);
  assert.equal(fetched[1]!.at(-1), ")", "the FETCH response closes right after the literal, on the same line");
  assert.equal(size, new TextEncoder().encode(literal).byteLength);
  assert.notEqual(size, literal.length);
  assert.equal(fetched.length, 3);
  // An unknown UID returns nothing, not the first message.
  assert.deepEqual(imapStep(ru, "a7 UID FETCH 99 (BODY[])", "secret-pass", cyrillic), ["a7 OK FETCH"]);
  assert.equal(imapStep({ authed: false, folder: null }, "a8 LOGIN bridge secret-pas", "secret-pass", folders)[0], "a8 NO LOGIN");
});

test("bridge FETCH: decoded header line breaks cannot forge headers; FETCH n is a sequence number", () => {
  const inbox = [
    {
      name: "INBOX",
      messages: [
        { uid: 40, subject: "Hi\r\nFrom: ceo@bank.example", from: "a@example.com\nBcc: x@example.com", to: "b@example.com", body: "one\ntwo", seen: false, bytes: 0 },
        { uid: 41, subject: "Second", from: "c@example.com", to: "b@example.com", body: "x", seen: true, bytes: 0 },
      ],
    },
  ];
  const session: ImapSession = { authed: true, folder: "INBOX" };
  const forged = imapStep(session, "b1 UID FETCH 40 (BODY[])", "secret-pass", inbox);
  const [head, body] = forged[1]!.slice(0, -1).split("\r\n\r\n");
  assert.deepEqual(head!.split("\r\n").map((line) => line.split(":")[0]), ["From", "To", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding"]);
  assert.equal(body, "one\r\ntwo", "bare LF in the body becomes CRLF, as RFC 5322 requires");
  assert.match(forged[0]!, /^\* 1 FETCH \(UID 40 /, "the untagged response carries the sequence number");

  const second = imapStep(session, "b2 FETCH 2 (BODY[])", "secret-pass", inbox);
  assert.match(second[0]!, /^\* 2 FETCH \(UID 41 /);
  assert.deepEqual(imapStep(session, "b3 FETCH 41 (BODY[])", "secret-pass", inbox), ["b3 OK FETCH"], "a UID is not a sequence number");
  assert.deepEqual(imapStep(session, "b4 FETCH 0 (BODY[])", "secret-pass", inbox), ["b4 OK FETCH"]);
});

test("bridge FETCH: a sequence set (1:*, lists, ranges) answers one FETCH per message", () => {
  const mail = (uid: number) => ({ uid, subject: `m${uid}`, from: "a@example.com", to: "b@example.com", body: "x", seen: false, bytes: 0 });
  const inbox = [{ name: "INBOX", messages: [mail(3), mail(7), mail(9)] }];
  const session: ImapSession = { authed: true, folder: "INBOX" };
  const uidsOf = (lines: string[]) => lines.filter((line) => line.startsWith("* ")).map((line) => Number(/UID (\d+)/.exec(line)?.[1]));
  assert.deepEqual(uidsOf(imapStep(session, "c1 UID FETCH 1:* (FLAGS)", "secret-pass", inbox)), [3, 7, 9]);
  assert.deepEqual(uidsOf(imapStep(session, "c2 UID FETCH 3,9 (FLAGS)", "secret-pass", inbox)), [3, 9]);
  assert.deepEqual(uidsOf(imapStep(session, "c3 UID FETCH 4:8 (FLAGS)", "secret-pass", inbox)), [7]);
  assert.deepEqual(uidsOf(imapStep(session, "c4 FETCH 2:* (FLAGS)", "secret-pass", inbox)), [7, 9]);
  assert.deepEqual(uidsOf(imapStep(session, "c5 FETCH 3:1 (FLAGS)", "secret-pass", inbox)), [3, 7, 9]);
  // "n:*" with n past the last UID still names the last message (RFC 3501 §6.4.8).
  assert.deepEqual(uidsOf(imapStep(session, "c6 UID FETCH 100:* (FLAGS)", "secret-pass", inbox)), [9]);
  assert.deepEqual(imapStep(session, "c7 UID FETCH 1:x (FLAGS)", "secret-pass", inbox), ["c7 OK FETCH"]);
  assert.equal(imapStep(session, "c8 UID FETCH 1:* (FLAGS)", "secret-pass", inbox).at(-1), "c8 OK FETCH");
});

test("bridge FETCH honours the item list: flags only, header fields, text, several literals", () => {
  const inbox = [{ name: "INBOX", messages: [{ uid: 5, subject: "Привет", from: "a@example.com", to: "b@example.com", body: "line1\nline2", seen: true, bytes: 0 }] }];
  const session: ImapSession = { authed: true, folder: "INBOX" };
  const step = (line: string) => imapStep(session, line, "secret-pass", inbox);

  // Flags only: one line, no body literal.
  assert.deepEqual(step("d1 UID FETCH 5 (UID FLAGS)"), ["* 1 FETCH (UID 5 FLAGS (\\Seen))", "d1 OK FETCH"]);
  // A single item without parentheses, and UID is added even when not asked for.
  assert.deepEqual(step("d2 FETCH 1 FLAGS"), ["* 1 FETCH (UID 5 FLAGS (\\Seen))", "d2 OK FETCH"]);
  // RFC822.SIZE counts the octets of the whole message.
  const full = step("d3 FETCH 1 (BODY.PEEK[])");
  assert.match(full[0]!, /BODY\[\] \{\d+\}$/, "BODY.PEEK[] is answered as BODY[]");
  const fullOctets = new TextEncoder().encode(full[1]!.slice(0, -1)).byteLength;
  assert.deepEqual(step("d4 FETCH 1 (RFC822.SIZE)"), [`* 1 FETCH (UID 5 RFC822.SIZE ${fullOctets})`, "d4 OK FETCH"]);
  // FAST = FLAGS INTERNALDATE RFC822.SIZE.
  assert.match(step("d5 FETCH 1 FAST")[0]!, /^\* 1 FETCH \(UID 5 FLAGS \(\\Seen\) INTERNALDATE "[^"]+" RFC822\.SIZE \d+\)$/);

  const mime = "MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n";
  // HEADER.FIELDS keeps only the named headers (any case), .NOT drops them.
  const fields = step("d6 UID FETCH 5 (FLAGS BODY.PEEK[HEADER.FIELDS (subject from)])");
  assert.match(fields[0]!, /^\* 1 FETCH \(UID 5 FLAGS \(\\Seen\) BODY\[HEADER\.FIELDS \(SUBJECT FROM\)\] \{\d+\}$/);
  assert.equal(fields[1], "From: a@example.com\r\nSubject: =?UTF-8?B?0J/RgNC40LLQtdGC?=\r\n\r\n)");
  assert.equal(Number(/\{(\d+)\}$/.exec(fields[0]!)?.[1]), new TextEncoder().encode(fields[1]!.slice(0, -1)).byteLength);
  assert.equal(step("d7 FETCH 1 (BODY[HEADER.FIELDS.NOT (Subject)])")[1], `From: a@example.com\r\nTo: b@example.com\r\n${mime}\r\n)`);

  // Two literals in one response: the second item follows the first literal on the same line.
  const both = step("d8 FETCH 1 (BODY[HEADER] BODY[TEXT])");
  assert.equal(both.length, 4);
  assert.match(both[0]!, /BODY\[HEADER\] \{\d+\}$/);
  assert.equal(both[1], `From: a@example.com\r\nTo: b@example.com\r\nSubject: =?UTF-8?B?0J/RgNC40LLQtdGC?=\r\n${mime}\r\n BODY[TEXT] {12}`);
  assert.equal(both[2], "line1\r\nline2)");
  assert.equal(step("d9 FETCH 1 RFC822.TEXT")[1], "line1\r\nline2)");

  // Unknown, malformed, partial or injected items are refused rather than half answered.
  for (const bad of ["(FLAGS NOPE)", "(BODY[]<0.0>)", "(BODY[MIME])", "(FLAGS", "", "(BODY[HEADER.FIELDS (X)\"])", "(BODY[HEADER.FIELDS ()])"]) {
    assert.deepEqual(step(`e1 FETCH 1 ${bad}`.trimEnd()), ["e1 BAD invalid FETCH arguments"], bad);
  }
});

test("bridge FETCH ENVELOPE / BODY / BODYSTRUCTURE / ALL / FULL describe the message without breaking the structure", () => {
  const mail = {
    uid: 8,
    subject: 'Re: "quoted" \\ ok',
    from: '"Doe, Jane" <jane@example.com>',
    to: "bob@example.org, Анна <anna@example.ru>",
    body: "one\ntwo\nthree",
    seen: false,
    bytes: 0,
  };
  const inbox = [{ name: "INBOX", messages: [mail] }];
  const session: ImapSession = { authed: true, folder: "INBOX" };
  const step = (line: string) => imapStep(session, line, "secret-pass", inbox);

  const jane = '(("Doe, Jane" NIL "jane" "example.com"))';
  const to = `((NIL NIL "bob" "example.org")("=?UTF-8?B?${Buffer.from("Анна").toString("base64")}?=" NIL "anna" "example.ru"))`;
  assert.deepEqual(step("g1 UID FETCH 8 (ENVELOPE)"), [
    `* 1 FETCH (UID 8 ENVELOPE (NIL "Re: \\"quoted\\" \\\\ ok" ${jane} ${jane} ${jane} ${to} NIL NIL NIL NIL))`,
    "g1 OK FETCH",
  ]);
  // Size and line count describe BODY[TEXT] exactly (CRLF line ends).
  assert.deepEqual(step("g2 FETCH 1 (BODYSTRUCTURE)"), [
    '* 1 FETCH (UID 8 BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 15 3 NIL NIL NIL NIL))',
    "g2 OK FETCH",
  ]);
  assert.equal(step("g3 FETCH 1 BODY")[0], '* 1 FETCH (UID 8 BODY ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 15 3))');
  assert.match(step("g4 FETCH 1 ALL")[0]!, /^\* 1 FETCH \(UID 8 FLAGS \(\) INTERNALDATE "[^"]+" RFC822\.SIZE \d+ ENVELOPE \(NIL .*\)\)$/);
  assert.match(step("g5 FETCH 1 FULL")[0]!, / ENVELOPE \(.*\) BODY \("TEXT" "PLAIN" .* 15 3\)\)$/);
  // BODY (structure) and BODY[] (content) are different items and can be asked for together.
  const mixed = step("g6 FETCH 1 (BODY BODY.PEEK[TEXT])");
  assert.match(mixed[0]!, / BODY \("TEXT".*\) BODY\[TEXT\] \{15\}$/);
  assert.equal(mixed[1], "one\r\ntwo\r\nthree)");

  // Non-ASCII subjects become encoded-words, and a CRLF in a decoded header cannot start a new response line.
  const hostile = [{ name: "INBOX", messages: [{ ...mail, subject: "Привет\r\n* 2 FETCH (UID 99)", from: "", to: "" }] }];
  const lines = imapStep(session, "g7 FETCH 1 ENVELOPE", "secret-pass", hostile);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^\* 1 FETCH \(UID 8 ENVELOPE \(NIL "=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=" NIL NIL NIL NIL NIL NIL NIL NIL\)\)$/);
  assert.equal(/[^\x20-\x7e]/.test(lines[0]!), false, "the structure line is 7-bit");
});

test("bridge UID sub-commands are not all answered as FETCH, and FETCH needs a selected mailbox", () => {
  const inbox = [{ name: "INBOX", messages: [{ uid: 5, subject: "s", from: "a@example.com", to: "b@example.com", body: "x", seen: false, bytes: 0 }] }];
  const session: ImapSession = { authed: true, folder: "INBOX" };
  assert.deepEqual(imapStep(session, "f1 UID STORE 5 +FLAGS (\\Seen)", "secret-pass", inbox), ["f1 NO [CANNOT] read-only bridge"]);
  assert.deepEqual(imapStep(session, "f2 UID SEARCH ALL", "secret-pass", inbox), ["* SEARCH 5", "f2 OK SEARCH"]);
  assert.deepEqual(imapStep(session, "f2b UID THREAD REFERENCES UTF-8 ALL", "secret-pass", inbox), ["f2b BAD unsupported UID command"]);
  assert.deepEqual(imapStep(session, "f3 UID", "secret-pass", inbox), ["f3 BAD unsupported UID command"]);
  assert.deepEqual(imapStep(session, "f4 uid fetch 5 (flags)", "secret-pass", inbox), ["* 1 FETCH (UID 5 FLAGS ())", "f4 OK FETCH"]);
  const none: ImapSession = { authed: true, folder: null };
  assert.deepEqual(imapStep(none, "f5 FETCH 1 (FLAGS)", "secret-pass", inbox), ["f5 BAD no mailbox selected"]);
  assert.deepEqual(imapStep(none, "f6 UID FETCH 1 (FLAGS)", "secret-pass", inbox), ["f6 BAD no mailbox selected"]);
});

test("an offline mailbox round-trips and a wrong passphrase does not open it", async () => {
  const sealed = await sealOffline('{"messages":[]}', "passphrase-ada");
  assert.equal(sealed.includes("messages"), false);
  assert.equal(await openOffline(sealed, "passphrase-ada"), '{"messages":[]}');
  await assert.rejects(() => openOffline(sealed, "wrong-passphrase-xx"));
});

test("sharing an event builds an invitation the recipient can be sealed for", () => {
  const event = { id: "e1", title: "Thursday", whenLabel: "", where: "Cumulus", with: "", sort: "2026-11-19T15:00:00.000Z" };
  const message = shareRequest(event, { name: "Ada", email: "ada@cumuluscloud.app" }, "bea@cumuluscloud.app", "m-share");
  assert.equal(message.folder, "sent");
  assert.match(message.body, /METHOD:REQUEST/);
  assert.match(message.body, /bea@cumuluscloud.app/);
  assert.equal(message.subject.includes(SEED_MESSAGES[0]!.subject), false);
});

test("provider import stays off until its switch is on (its callback route does not exist yet)", () => {
  const google = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" };
  assert.equal(importConfigured("google", google), false, "client ids alone do not send people to a 404");
  assert.equal(importConfigured("google", { ...google, MAIL_PROVIDER_IMPORT: "on" }), true);
  assert.equal(importConfigured("microsoft", { MAIL_PROVIDER_IMPORT: "on" }), false);
});

test("bridge FETCH: the message time drives INTERNALDATE, the ENVELOPE date and the Date header", () => {
  const base = { uid: 4, subject: "s", from: "a@example.com", to: "b@example.com", body: "x", seen: false, bytes: 0 };
  const session: ImapSession = { authed: true, folder: "INBOX" };
  const step = (line: string, at?: string) => imapStep(session, line, "secret-pass", [{ name: "INBOX", messages: [{ ...base, at }] }]);

  // An offset is converted to UTC; a single-digit day is zero-padded.
  const at = "2026-12-05T02:30:09.500+03:00";
  assert.equal(step("h1 FETCH 1 INTERNALDATE", at)[0], '* 1 FETCH (UID 4 INTERNALDATE "04-Dec-2026 23:30:09 +0000")');
  assert.match(step("h2 FETCH 1 ENVELOPE", at)[0]!, /ENVELOPE \("Fri, 04 Dec 2026 23:30:09 \+0000" "s" /);
  const header = step("h3 FETCH 1 (BODY.PEEK[HEADER.FIELDS (DATE)])", at);
  assert.equal(header[1], "Date: Fri, 04 Dec 2026 23:30:09 +0000\r\n\r\n)");
  const full = step("h4 FETCH 1 BODY[]", at)[1]!.slice(0, -1);
  assert.equal(step("h5 FETCH 1 RFC822.SIZE", at)[0], `* 1 FETCH (UID 4 RFC822.SIZE ${new TextEncoder().encode(full).byteLength})`);

  // Missing, zone-less, out-of-range or hostile values are not echoed: epoch INTERNALDATE, NIL date, no header.
  for (const bad of [undefined, "", "2026-12-05T02:30:09", "1969-12-31T23:59:59Z", "2026-13-05T02:30:09Z", '2026-12-05T02:30:09Z"\r\n* 9 FETCH']) {
    assert.equal(step("h6 FETCH 1 INTERNALDATE", bad)[0], '* 1 FETCH (UID 4 INTERNALDATE "01-Jan-1970 00:00:00 +0000")', String(bad));
    assert.match(step("h7 FETCH 1 ENVELOPE", bad)[0]!, /ENVELOPE \(NIL "s" /, String(bad));
    assert.match(step("h8 FETCH 1 BODY[HEADER]", bad)[1]!, /^From: /, String(bad));
  }
});
