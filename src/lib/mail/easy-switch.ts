import { createHmac, timingSafeEqual } from "node:crypto";
import { htmlToText } from "./mime.ts";
import type { MailMessage } from "./model.ts";

export type ImportProvider = "google" | "microsoft";

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_LIST = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const MS_AUTH = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const MS_TOKEN = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const MS_LIST = "https://graph.microsoft.com/v1.0/me/messages";
/** Each call to Google or Microsoft during an import; a stalled provider must not hold the request open. */
const PROVIDER_TIMEOUT_MS = 20_000;

/**
 * Off unless MAIL_PROVIDER_IMPORT=on as well as the provider's client. The provider sends the person
 * back to /api/import/<provider>/callback (src/routes/api/import/$provider/callback.ts), which runs
 * `importFromProvider` for the signed-in mailbox the state was issued to.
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
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("The provider refused the code");
  const json = (await response.json()) as TokenResponse;
  if (!json.access_token) throw new Error("The provider returned no token");
  return json.access_token;
}

function messageFrom(id: string, from: string, to: string, subject: string, body: string, at: string): MailMessage {
  const person = (raw: string) => {
    // Header values come from whoever sent the mail: bounded before the regexes below.
    const value = raw.slice(0, 2_000);
    const email = /[\w.+-]+@[\w.-]+/.exec(value)?.[0]?.toLowerCase() ?? "imported@localhost";
    const name = value.replace(/<[^<>]+>/, "").replace(/"/g, "").trim() || email;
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

/** One MIME part of a Gmail `format=full` message (users.messages.get). */
type GmailPart = { mimeType?: string; body?: { data?: string }; parts?: GmailPart[] };

/**
 * The readable text of a Gmail message. A single-part message has its text in `payload.body.data`; a
 * multipart one (almost all real mail: text plus HTML, attachments) has an empty body there and the text
 * in `payload.parts`, nested for multipart/mixed around multipart/alternative. The first text/plain part
 * wins; failing that the first text/html part, as plain text. Depth and part count are bounded.
 */
export function gmailBodyText(payload: GmailPart | undefined): string {
  if (!payload) return "";
  const decode = (data: string) => Buffer.from(data, "base64url").toString("utf8");
  let html: string | null = null;
  let visited = 0;
  const walk = (part: GmailPart, depth: number): string | null => {
    if (++visited > 200 || depth > 12) return null;
    const type = (part.mimeType ?? "").toLowerCase();
    const data = typeof part.body?.data === "string" ? part.body.data : "";
    if (data && (type === "" || type === "text/plain")) return decode(data);
    if (data && type === "text/html" && html === null) html = decode(data);
    for (const child of Array.isArray(part.parts) ? part.parts : []) {
      const found = child && typeof child === "object" ? walk(child, depth + 1) : null;
      if (found !== null) return found;
    }
    return null;
  };
  const text = walk(payload, 0);
  if (text !== null) return text;
  return html === null ? "" : htmlToText(html);
}

export function messagesFromGmail(pages: Array<{ id?: string; payload?: GmailPart & { headers?: Array<{ name: string; value: string }> } }>): MailMessage[] {
  return pages.flatMap((page) => {
    if (!page.id) return [];
    const headers = new Map((page.payload?.headers ?? []).map((header) => [header.name.toLowerCase(), header.value]));
    const body = gmailBodyText(page.payload);
    return [messageFrom(page.id, headers.get("from") ?? "", headers.get("to") ?? "", headers.get("subject") ?? "", body, headers.get("date") ?? "")];
  });
}

export function messagesFromGraph(rows: Array<{ id?: string; from?: { emailAddress?: { name?: string; address?: string } }; subject?: string; bodyPreview?: string; body?: { contentType?: string; content?: string }; receivedDateTime?: string }>): MailMessage[] {
  return rows.flatMap((row) => {
    if (!row.id) return [];
    const from = row.from?.emailAddress;
    // The whole body (asked for as text); bodyPreview is only its first 255 characters.
    const content = typeof row.body?.content === "string" ? row.body.content : "";
    const body = content ? (row.body?.contentType?.toLowerCase() === "html" ? htmlToText(content) : content) : (row.bodyPreview ?? "");
    return [messageFrom(row.id, `${from?.name ?? ""} <${from?.address ?? ""}>`, "", row.subject ?? "", body, row.receivedDateTime ?? "")];
  });
}

export async function listProviderMessages(provider: ImportProvider, accessToken: string, fetcher: typeof fetch): Promise<MailMessage[]> {
  if (provider === "google") {
    const list = await fetcher(`${GOOGLE_LIST}?maxResults=20`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
    if (!list.ok) throw new Error("Gmail refused the mailbox read");
    const ids = ((await list.json()) as { messages?: Array<{ id: string }> }).messages ?? [];
    const pages = [];
    for (const item of ids.slice(0, 20)) {
      const one = await fetcher(`${GOOGLE_LIST}/${item.id}?format=full`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
      if (one.ok) pages.push((await one.json()) as Parameters<typeof messagesFromGmail>[0][number]);
    }
    return messagesFromGmail(pages);
  }
  const list = await fetcher(`${MS_LIST}?$top=20&$select=id,subject,bodyPreview,body,from,receivedDateTime`, {
    headers: { authorization: `Bearer ${accessToken}`, prefer: 'outlook.body-content-type="text"' },
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!list.ok) throw new Error("Outlook refused the mailbox read");
  const rows = ((await list.json()) as { value?: Parameters<typeof messagesFromGraph>[0] }).value ?? [];
  return messagesFromGraph(rows);
}

/** Why an import callback was refused (the route answers every one the same way). */
export class ImportRefusedError extends Error {
  readonly reason: "state" | "provider" | "code";
  constructor(reason: "state" | "provider" | "code") {
    super(`Import refused: ${reason}`);
    this.reason = reason;
    this.name = "ImportRefusedError";
  }
}

/**
 * The callback's work, without the database: check the state was issued for this provider AND for the
 * mailbox that is signed in now (so a link started by someone else cannot pull this person's mail into
 * their mailbox, nor the other way round), trade the code for a token and read the newest messages.
 * The token is used for this one read and never stored.
 */
export async function importFromProvider(input: {
  provider: string;
  code: string | null;
  state: string | null;
  sessionTenantId: string;
  secret: string;
  appHost: string;
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  now?: number;
}): Promise<{ provider: ImportProvider; messages: MailMessage[] }> {
  const env = input.env ?? process.env;
  const provider = input.provider;
  if (provider !== "google" && provider !== "microsoft") throw new ImportRefusedError("provider");
  if (!importConfigured(provider, env)) throw new ImportRefusedError("provider");
  const state = input.state && input.state.length <= 1_000 ? readImportState(input.state, input.secret, input.now) : null;
  if (!state || state.provider !== provider || state.tenantId !== input.sessionTenantId) throw new ImportRefusedError("state");
  const code = input.code ?? "";
  if (!code || code.length > 4_096) throw new ImportRefusedError("code");
  const fetcher = input.fetcher ?? fetch;
  const token = await exchangeCode(provider, code, input.appHost, env, fetcher);
  return { provider, messages: await listProviderMessages(provider, token, fetcher) };
}
