/**
 * The English privacy notice for the US copy (`/legal/privacy`), written from what the code does. It is
 * served as a visible draft (noindex) until `MAIL_LEGAL_US_REVIEWED=yes` says the owner has had the wording
 * checked. Where the notice names a collection, the code that does it is named in a comment here, so the
 * two stay in step: change one, change the other (and `docs/play-data-safety.md`).
 */
import { markdownToHtml } from "./render.ts";

export const PRIVACY_US = `# Privacy notice: Cumulus://Mail

## Who we are

Cumulus://Mail is a product of Infinitum Corporation. You sign in with a Cumulus ID. Mail has no password of its own.

## What we collect

- **Your Cumulus ID**: its identifier, handle, name and email address, to open your mailbox.
- **Your mail**: messages, attachments, contacts and calendar you store. Subjects, addresses, snippets and headers are encrypted in our database; attachments are encrypted at rest. We do not scan mail for ads.
- **Page views and sessions** (Amplitude, US region): which page was opened and when a session started. No form contents, no session replay, no IP address stored by us in the analytics profile.
- **Usage events** (HRVST): the name of the screen or action (for example a section opened, a message sent) with at most eight small properties. Never message content, addresses, or names. They go into your own Infinitum user file; you can export or erase them from HRVST.
- **Ads** (mobile apps only): Google AdMob shows ads. Google may use an advertising identifier. Where the law requires it, a consent form (Google User Messaging Platform) is shown first, and on iOS the system asks before any tracking.

## Why

To run your mailbox, keep the service safe, understand which features are used, and pay for the free service with ads on mobile.

## Who else receives it

Google (AdMob, mobile only), Amplitude (page views and sessions), and our hosting providers. We do not sell your mail.

## Your choices

- **Download your data**: Settings, then Your data.
- **Delete your account**: Settings, then Delete. A 7-day grace period applies, then everything is deleted for good. Without the app: /account/delete.
- **Ads**: change your ad consent choice from the app's privacy options where the consent form offers it.

## Contact

Write to the address on our website, infinitumcorporation.ai.
`;

export function usReviewed(env: Record<string, string | undefined> = process.env): boolean {
  return env.MAIL_LEGAL_US_REVIEWED?.trim().toLowerCase() === "yes";
}

export function privacyUsHtml(env: Record<string, string | undefined> = process.env): { html: string; draft: boolean } {
  const draft = !usReviewed(env);
  const banner = draft
    ? `<p style="border:2px solid #8a5300;padding:1rem"><strong>DRAFT.</strong> This notice has not been reviewed and is not final.</p>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${draft ? '<meta name="robots" content="noindex, nofollow">\n' : ""}<title>Privacy notice — Cumulus://Mail</title>
<style>:root{color-scheme:light dark}body{margin:0 auto;max-width:46rem;padding:2rem 1rem;font:16px/1.6 system-ui,sans-serif}a{color:inherit}</style>
</head>
<body>
${banner}
${markdownToHtml(PRIVACY_US)}
<footer><a href="/account/delete">Delete your account</a> · <a href="/">Cumulus://Mail</a></footer>
</body>
</html>
`;
  return { html, draft };
}
