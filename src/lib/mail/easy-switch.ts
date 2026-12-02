import { createHmac, timingSafeEqual } from "node:crypto";
import type { MailMessage } from "./model.ts";

export type ImportProvider = "google" | "microsoft";

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_LIST = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const MS_AUTH = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const MS_TOKEN = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const MS_LIST = "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages";

/**
 * Off unless MAIL_PROVIDER_IMPORT=on as well as the provider's client: the provider sends the person
 * back to /api/import/<provider>/callback (src/routes/api/import/$provider.callback.ts), whose
 * redirect URI must be registered with that client first, or the provider refuses the sign-in.
 */
export function importConfigured(provider: ImportProvider, env: Record<string, string | undefined> = process.env): boolean {
  if (env.MAIL_PROVIDER_IMPORT?.trim().toLowerCase() !== "on") return false;
  if (provider === "google") return Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
  return Boolean(env.MICROSOFT_CLIENT_ID?.trim() && env.MICROSOFT_CLIENT_SECRET?.trim());
}

function client(provider: ImportProvider, env: Record<string, string | undefined>): { id: string; secret: string } {
  if (provider === "google") return { id: env.GOOGLE_CLIENT_ID?.trim() ?? "", secret: env.GOOGLE_CLIENT_SECRET?.trim() ?? "" };
  return { id: env.MICROSOFT_CLIENT_ID?.trim() ?? "", secret: env.MICROSOFT_CLIENT_SECRET?.trim() ?? "" };
}

function redirectUri(provider: ImportProvider, appHost: string): string {
  return `https://${appHost}/api/import/${provider}/callback`;
}

/**
 * Signs with a key derived for this one use, like the data-export links and the deletion audit, so the
 * state handed to the browser is never an HMAC under MAIL_BLOB_KEY itself (which also keys the blind
 * indexes when MAIL_BLIND_KEY is unset). A state lives 10 minutes, so nothing issued before this matters.
 */
function sign(payload: string, secret: string): string {
  const key = createHmac("sha256", secret).update("cumulus-mail/easy-switch-state/v1").digest();
  return createHmac("sha256", key).update(payload).digest("base64url");
}

export function importState(provider: ImportProvider, tenantId: string, secret: string, now = Date.now()): string {
  const payload = `${provider}.${Buffer.from(tenantId).toString("base64url")}.${now + 10 * 60_000}`;
  return `${payload}.${sign(payload, secret)}`;
}

export function readImportState(state: string, secret: string, now = Date.now()): { provider: ImportProvider; tenantId: string } | null {
  const [provider, tenant, exp, mac] = state.split(".");
  if ((provider !== "google" && provider !== "microsoft") || !tenant || !exp || !mac) return null;
  const payload = `${provider}.${tenant}.${exp}`;
  const expected = sign(payload, secret);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (Number(exp) < now) return null;
  return { provider, tenantId: Buffer.from(tenant, "base64url").toString() };
}

export function authorizeUrl(provider: ImportProvider, appHost: string, state: string, env: Record<string, string | undefined> = process.env): string {
  const { id } = client(provider, env);
  if (!id) throw new Error(provider === "google" ? "GOOGLE_CLIENT_ID is not set" : "MICROSOFT_CLIENT_ID is not set");
  const url = new URL(provider === "google" ? GOOGLE_AUTH : MS_AUTH);
  url.searchParams.set("client_id", id);
  url.searchParams.set("redirect_uri", redirectUri(provider, appHost));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  url.searchParams.set("scope", provider === "google" ? "https://www.googleapis.com/auth/gmail.readonly" : "https://graph.microsoft.com/Mail.Read");
  return url.toString();
}

type TokenResponse = { access_token?: string };

export async function exchangeCode(
  provider: ImportProvider,
  code: string,
  appHost: string,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch,
): Promise<string> {
  const { id, secret } = client(provider, env);
  const body = new URLSearchParams({
    client_id: id,
    client_secret: secret,
    code,
    grant_type: "authorization_code",
    redirect_uri: redirectUri(provider, appHost),
  });
  const response = await fetcher(provider === "google" ? GOOGLE_TOKEN : MS_TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) throw new Error("The provider refused the code");
  const json = (await response.json()) as TokenResponse;
  if (!json.access_token) throw new Error("The provider returned no token");
  return json.access_token;
}

function messageFrom(id: string, from: string, to: string, subject: string, body: string, at: string): MailMessage {
  const person = (value: string) => {
    const email = /[\w.+-]+@[\w.-]+/.exec(value)?.[0]?.toLowerCase() ?? "imported@localhost";
    const name = value.replace(/<[^>]+>/, "").replace(/"/g, "").trim() || email;
    return { name: name.slice(0, 200), email };
  };
  return {
    id: `imp-${id.replace(/[^A-Za-z0-9]/g, "").slice(0, 40)}`,
    threadId: `imp-${id.replace(/[^A-Za-z0-9]/g, "").slice(0, 40)}`,
    folder: "inbox",
    from: person(from),
    to: [person(to || "me@localhost")],
    cc: [],
    subject: subject.slice(0, 500) || "(no subject)",
    body: body.slice(0, 100_000),
    at: Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString(),
    unread: true,
    starred: false,
    labels: ["Imported"],
  };
}

type GmailPart = { mimeType?: string; body?: { data?: string }; parts?: GmailPart[] };

/** The first text/plain part, else the first text/html part with its tags taken out, else the top body. */
function gmailBody(payload: GmailPart | undefined): string {
  if (!payload) return "";
  const find = (part: GmailPart, type: string): string | null => {
    if (part.mimeType?.toLowerCase() === type && part.body?.data) return part.body.data;
    for (const child of part.parts ?? []) {
      const found = find(child, type);
      if (found) return found;
    }
    return null;
  };
  const decode = (data: string) => Buffer.from(data, "base64url").toString("utf8");
  const plain = find(payload, "text/plain");
  if (plain) return decode(plain);
  const html = find(payload, "text/html");
  if (html) return textFromHtml(decode(html));
  return payload.body?.data ? decode(payload.body.data) : "";
}

/** Plain text out of an HTML body: no tags, scripts or styles, common entities decoded. */
export function textFromHtml(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function messagesFromGmail(pages: Array<{ id?: string; payload?: GmailPart & { headers?: Array<{ name: string; value: string }> } }>): MailMessage[] {
  return pages.flatMap((page) => {
    if (!page.id) return [];
    const headers = new Map((page.payload?.headers ?? []).map((header) => [header.name.toLowerCase(), header.value]));
    const body = gmailBody(page.payload);
    return [messageFrom(page.id, headers.get("from") ?? "", headers.get("to") ?? "", headers.get("subject") ?? "", body, headers.get("date") ?? "")];
  });
}

type GraphRecipient = { emailAddress?: { name?: string; address?: string } };

export function messagesFromGraph(
  rows: Array<{
    id?: string;
    from?: GraphRecipient;
    toRecipients?: GraphRecipient[];
    subject?: string;
    bodyPreview?: string;
    body?: { contentType?: string; content?: string };
    receivedDateTime?: string;
  }>,
): MailMessage[] {
  return rows.flatMap((row) => {
    if (!row.id) return [];
    const from = row.from?.emailAddress;
    const to = row.toRecipients?.[0]?.emailAddress;
    const content = row.body?.content ?? "";
    const body = content ? (row.body?.contentType?.toLowerCase() === "html" ? textFromHtml(content) : content) : row.bodyPreview ?? "";
    return [
      messageFrom(
        row.id,
        `${from?.name ?? ""} <${from?.address ?? ""}>`,
        to?.address ? `${to.name ?? ""} <${to.address}>` : "",
        row.subject ?? "",
        body,
        row.receivedDateTime ?? "",
      ),
    ];
  });
}

/**
 * The provider's messages added to the mailbox: one already here (the same provider id, so a second
 * import of the same mail) is skipped, and no more are added than the plan's message count leaves room
 * for. Returns what was added, newest first as the provider listed them.
 */
export function mergeImported(existing: MailMessage[], imported: MailMessage[], limit: number): { messages: MailMessage[]; added: number } {
  const seen = new Set(existing.map((message) => message.id));
  const room = Math.max(0, limit - existing.length);
  const fresh: MailMessage[] = [];
  for (const message of imported) {
    if (fresh.length >= room) break;
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    fresh.push(message);
  }
  return { messages: [...fresh, ...existing], added: fresh.length };
}

export async function listProviderMessages(provider: ImportProvider, accessToken: string, fetcher: typeof fetch): Promise<MailMessage[]> {
  if (provider === "google") {
    const list = await fetcher(`${GOOGLE_LIST}?maxResults=20&labelIds=INBOX`, { headers: { authorization: `Bearer ${accessToken}` } });
    if (!list.ok) throw new Error("Gmail refused the mailbox read");
    const ids = ((await list.json()) as { messages?: Array<{ id: string }> }).messages ?? [];
    const pages = [];
    for (const item of ids.slice(0, 20)) {
      const one = await fetcher(`${GOOGLE_LIST}/${item.id}?format=full`, { headers: { authorization: `Bearer ${accessToken}` } });
      if (one.ok) pages.push((await one.json()) as Parameters<typeof messagesFromGmail>[0][number]);
    }
    return messagesFromGmail(pages);
  }
  const list = await fetcher(`${MS_LIST}?$top=20&$select=id,subject,body,bodyPreview,from,toRecipients,receivedDateTime`, {
    headers: { authorization: `Bearer ${accessToken}`, prefer: 'outlook.body-content-type="text"' },
  });
  if (!list.ok) throw new Error("Outlook refused the mailbox read");
  const rows = ((await list.json()) as { value?: Parameters<typeof messagesFromGraph>[0] }).value ?? [];
  return messagesFromGraph(rows);
}

export type CallbackCheck =
  | { ok: false; result: "failed" | "cancelled" }
  | { ok: true; provider: ImportProvider; tenantId: string; code: string };

/**
 * What the provider's redirect back may do, before any session or provider call: the import must be on
 * for that provider, and the state signed by this server, unexpired and issued for the same provider.
 * A person who declined at the provider (an `error`, or no code) gets "cancelled".
 */
export function checkCallback(
  provider: string,
  query: { code?: string | null; state?: string | null; error?: string | null },
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): CallbackCheck {
  if (provider !== "google" && provider !== "microsoft") return { ok: false, result: "failed" };
  if (!importConfigured(provider, env)) return { ok: false, result: "failed" };
  const secret = env.MAIL_BLOB_KEY?.trim();
  const state = secret && query.state ? readImportState(query.state, secret, now) : null;
  if (!state || state.provider !== provider) return { ok: false, result: "failed" };
  if (query.error || !query.code) return { ok: false, result: "cancelled" };
  return { ok: true, provider, tenantId: state.tenantId, code: query.code };
}
