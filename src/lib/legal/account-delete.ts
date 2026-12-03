/**
 * The public "how to delete your account" page (`/account/delete`). Google Play requires a web URL
 * where a person can ask for deletion without installing the app. Plain server-rendered HTML, no script.
 *
 * It describes what the app really does: Settings, then Delete, starts a 7-day grace period that can be
 * cancelled; after it the mailbox and its files are deleted for good. Cumulus ID (the sign-in account) is
 * managed at its own site, so the page links there rather than promising what Mail cannot do.
 */
const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export type DeletePageInput = { lang: "en" | "ru"; appUrl: string; idUrl: string };

const COPY = {
  en: {
    h1: "Delete your Cumulus://Mail account",
    steps: [
      "Open Cumulus://Mail and sign in with your Cumulus ID.",
      "Go to Settings, then Delete.",
      "Choose Delete mailbox, then Delete in 7 days to confirm. The confirmation lists what will be removed.",
    ],
    what: "What happens",
    after:
      "Deletion starts a 7-day grace period. Until the date shown you can open Settings and cancel. After that date the mailbox, its messages, attachments, contacts and calendar are deleted for good and cannot be restored.",
    cid: "Your Cumulus ID is a separate account kept by Cumulus ID. To close it, sign in at",
    open: "Open Cumulus://Mail",
    privacy: "Privacy policy",
  },
  ru: {
    h1: "Удаление аккаунта Cumulus://Mail",
    steps: [
      "Откройте Cumulus://Mail и войдите через Cumulus ID.",
      "Перейдите в «Настройки», затем «Удалить».",
      "Нажмите «Удалить ящик…», затем «Удалить через 7 дней» для подтверждения. В подтверждении перечислено, что будет удалено.",
    ],
    what: "Что произойдёт",
    after:
      "Удаление начинает 7-дневный льготный период. До указанной даты его можно отменить в настройках. После этой даты почтовый ящик, письма, вложения, контакты и календарь удаляются безвозвратно.",
    cid: "Cumulus ID — отдельная учётная запись. Чтобы закрыть её, войдите на",
    open: "Открыть Cumulus://Mail",
    privacy: "Политика конфиденциальности",
  },
} as const;

export function accountDeleteHtml({ lang, appUrl, idUrl }: DeletePageInput): string {
  const t = COPY[lang];
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(t.h1)}</title>
<style>:root{color-scheme:light dark}body{margin:0 auto;max-width:40rem;padding:2rem 1rem;font:16px/1.6 system-ui,sans-serif}a{color:inherit}</style>
</head>
<body>
<h1>${escape(t.h1)}</h1>
<ol>${t.steps.map((s) => `<li>${escape(s)}</li>`).join("")}</ol>
<h2>${escape(t.what)}</h2>
<p>${escape(t.after)}</p>
<p>${escape(t.cid)} <a href="${escape(idUrl)}">${escape(idUrl)}</a>.</p>
<p><a href="${escape(appUrl)}">${escape(t.open)}</a> · <a href="/legal/privacy">${escape(t.privacy)}</a></p>
</body>
</html>
`;
}
