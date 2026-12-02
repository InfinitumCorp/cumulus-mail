/**
 * The folder list a bridge shows as IMAP mailboxes: the app's system folders with their RFC 6154
 * special-use attributes, then the mailbox's own folders by name. Quarantine is left out: releasing mail
 * from it has its own checks in the app, and a bridge is read-only. Read-only: nothing here writes.
 */
import type { MailQuery } from "../query.ts";
import { isCustomFolderId } from "../folders.ts";
import { readSettings } from "../records.ts";

export type BridgeFolderInfo = {
  /** The app's folder id, which every other bridge call takes. */
  id: string;
  /** The IMAP mailbox name a client shows. */
  name: string;
  /** RFC 6154 special-use attribute, if any. */
  special?: "\\Sent" | "\\Drafts" | "\\Archive" | "\\Trash";
};

export const SYSTEM_FOLDERS: BridgeFolderInfo[] = [
  { id: "inbox", name: "INBOX" },
  { id: "sent", name: "Sent", special: "\\Sent" },
  { id: "drafts", name: "Drafts", special: "\\Drafts" },
  { id: "archive", name: "Archive", special: "\\Archive" },
  { id: "trash", name: "Trash", special: "\\Trash" },
];

/** A folder name as an IMAP mailbox name: no hierarchy delimiter, no control characters, not a system name. */
export function mailboxName(name: string, taken: Set<string>): string {
  const printable = [...name].map((ch) => (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f ? " " : ch)).join("");
  let clean = printable.replace(/[/%*\\"]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100) || "Folder";
  let candidate = clean;
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) candidate = `${clean} (${n})`;
  clean = candidate;
  taken.add(clean.toLowerCase());
  return clean;
}

export async function listBridgeFolders(db: MailQuery, tenantId: string): Promise<BridgeFolderInfo[]> {
  const settings = await readSettings(db, tenantId);
  const taken = new Set(SYSTEM_FOLDERS.map((folder) => folder.name.toLowerCase()));
  const own = (settings.folders ?? [])
    .filter((folder) => isCustomFolderId(folder?.id))
    .map((folder) => ({ id: folder.id, name: mailboxName(String(folder.name ?? ""), taken) }));
  return [...SYSTEM_FOLDERS, ...own];
}
