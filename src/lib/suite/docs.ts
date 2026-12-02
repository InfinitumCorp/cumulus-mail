import { newId } from "../mail/bytes.ts";

/**
 * Cumulus Docs: plain-text documents kept with the mailbox settings, encrypted
 * at rest like the calendar (settings.ts). The server never reads the body.
 */
export type SuiteDoc = {
  id: string;
  title: string;
  body: string;
  /** Last edit, ISO instant. */
  at: string;
};

// Documents live inside the sealed mailbox settings row (like the calendar),
// so the caps keep that row's size in check: 25 documents of 20,000 characters.
export const MAX_DOCS = 25;
export const MAX_DOC_TITLE = 200;
export const MAX_DOC_BODY = 20_000;

/**
 * Room for one more document. The server keeps only the newest MAX_DOCS (sanitizeDocs), so a
 * document made past the cap would silently push the oldest one out on the next save.
 */
export function canAddDoc(docs: SuiteDoc[]): boolean {
  return docs.length < MAX_DOCS;
}

export function newDoc(title: string, now = new Date()): SuiteDoc {
  return {
    id: newId("doc"),
    title: cleanDocTitle(title) || "Untitled document",
    body: "",
    at: now.toISOString(),
  };
}

/** One line, no control characters, within the stored cap. */
export function cleanDocTitle(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\r\n\t]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_DOC_TITLE) : "";
}

export function wordCount(body: string): number {
  const words = body.trim().split(/\s+/).filter(Boolean);
  return words.length;
}

/** The first non-empty lines of the body, for the document list. */
export function docExcerpt(body: string, max = 160): string {
  const text = body.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Newest edit first; documents never read stay in creation order behind them. */
export function sortDocs(docs: SuiteDoc[]): SuiteDoc[] {
  return [...docs].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** Save one edit: replaces the body and stamps the time. Unknown ids are ignored. */
export function withDocBody(docs: SuiteDoc[], id: string, body: string, now = new Date()): SuiteDoc[] {
  const at = now.toISOString();
  return docs.map((doc) => (doc.id === id ? { ...doc, body: body.slice(0, MAX_DOC_BODY), at } : doc));
}

export function withDocTitle(docs: SuiteDoc[], id: string, title: string, now = new Date()): SuiteDoc[] {
  const clean = cleanDocTitle(title);
  if (!clean) return docs;
  return docs.map((doc) => (doc.id === id ? { ...doc, title: clean, at: now.toISOString() } : doc));
}

/** A settings payload as stored: drops anything the client is not allowed to invent. */
export function sanitizeDocs(value: unknown): SuiteDoc[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const docs: SuiteDoc[] = [];
  for (const item of value) {
    const doc = asDoc(item);
    if (!doc || seen.has(doc.id)) continue;
    seen.add(doc.id);
    docs.push(doc);
  }
  // Keep the newest when a stale tab sends more than the cap.
  return docs.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, MAX_DOCS);
}

function asDoc(value: unknown): SuiteDoc | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Partial<SuiteDoc>;
  if (typeof row.id !== "string" || !/^doc-[0-9a-f]{24}$/.test(row.id)) return null;
  const at = typeof row.at === "string" && Number.isFinite(Date.parse(row.at)) ? new Date(row.at).toISOString() : new Date(0).toISOString();
  return {
    id: row.id,
    title: cleanDocTitle(row.title) || "Untitled document",
    body: typeof row.body === "string" ? row.body.slice(0, MAX_DOC_BODY) : "",
    at,
  };
}
