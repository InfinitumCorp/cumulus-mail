import assert from "node:assert/strict";
import { test } from "node:test";
import { accountDeleteHtml } from "./account-delete.ts";

test("the public deletion page names the real controls, the grace period and escapes its inputs", () => {
  const html = accountDeleteHtml({ lang: "en", appUrl: "/", idUrl: 'https://id.example/"x' });
  assert.match(html, /Delete mailbox/);
  assert.match(html, /7-day grace period/);
  assert.ok(!html.includes('example/"x'), "the issuer URL must be escaped");
  assert.match(html, /&quot;/);
  assert.match(accountDeleteHtml({ lang: "ru", appUrl: "/", idUrl: "https://ru.id" }), /lang="ru"/);
});
