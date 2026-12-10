import assert from "node:assert/strict";
import { test } from "node:test";
import type { MailMessage } from "./model.ts";
import { assessPhishing, classifyLink, stripRemoteImages } from "./safety.ts";

function msg(body: string, extra: Partial<MailMessage> = {}): MailMessage {
  return {
    id: "m1",
    threadId: "m1",
    folder: "inbox",
    from: { name: "Shop", email: "news@shop.example" },
    to: [],
    cc: [],
    subject: "Hello",
    body,
    at: "2026-11-01T10:00:00.000Z",
    unread: true,
    starred: false,
    labels: [],
    ...extra,
  } as MailMessage;
}

test("classifyLink: punycode in any label is flagged, not only the first", () => {
  assert.equal(classifyLink("https://xn--pple-43d.com/login").suspicious, true);
  assert.equal(classifyLink("https://login.xn--pple-43d.com/").suspicious, true);
  // A Unicode lookalike is turned into punycode by the URL parser, then flagged.
  assert.equal(classifyLink("https://secure.аpple.com/").suspicious, true);
  assert.equal(classifyLink("https://shop.example/xn--path").suspicious, false);
  assert.equal(classifyLink("https://mail.cumuluscloud.app/inbox").suspicious, false);
});

test("assessPhishing: a host that only ends in cumuluscloud.app is off Cumulus", () => {
  const urgent = (href: string) => assessPhishing(msg(`Urgent: verify your account at ${href}`)).reasons;
  assert.ok(!urgent("https://id.cumuluscloud.app/verify").some((r) => r.includes("links off Cumulus")));
  assert.ok(urgent("https://evilcumuluscloud.app/verify").some((r) => r.includes("links off Cumulus")));
});

test("stripRemoteImages: http(s) and protocol-relative images are remote; data: and cid: stay", () => {
  const html = [
    '<img src="https://t.example/p.gif">',
    "<IMG SRC=http://t.example/p.gif>",
    '<img src="//t.example/p.gif">',
    "<img src=' https://t.example/p.gif'>",
    '<img src="data:image/png;base64,AAAA">',
    '<img src="cid:logo">',
  ].join("");
  const out = stripRemoteImages(html);
  assert.equal(out.blocked, 4);
  assert.equal(out.html, '<img src="data:image/png;base64,AAAA"><img src="cid:logo">');
});

test("stripRemoteImages: a long run of spaces in a tag is linear, not a backtracking stall", () => {
  const tag = `<img src=${" ".repeat(50_000)}x>`;
  const started = Date.now();
  assert.equal(stripRemoteImages(tag).blocked, 0);
  assert.ok(Date.now() - started < 1000);
});
