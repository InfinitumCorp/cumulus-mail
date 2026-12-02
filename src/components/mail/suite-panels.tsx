import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Copy, FileText, Folder, Mic, MicOff, Plus, Star, Table2, Trash2, Upload, Video, VideoOff, X } from "lucide-react";
import { driveCreateFolder, driveDelete, driveDownload, driveEmptyTrash, driveList, driveUpdate, driveUpload } from "@/lib/mail/api";
import { base64ToBytes, bytesToBase64 } from "@/lib/mail/bytes";
import { canAddDoc, docExcerpt, MAX_DOC_BODY, MAX_DOCS, newDoc, sortDocs, wordCount, withDocBody, withDocTitle, type SuiteDoc } from "@/lib/suite/docs";
import {
  canAddSheet,
  columnLabel,
  evaluateSheet,
  gridExtent,
  MAX_CELL_TEXT,
  MAX_CELLS,
  MAX_SHEETS,
  moveCell,
  newSheet,
  sortSheets,
  withCell,
  withSheetTitle,
  type SuiteSheet,
} from "@/lib/suite/sheets";
import { driveFolders, driveSizeLabel, driveUsage, folderCrumbs, FOLDER_TYPE, planDriveUpload, sortDriveRows, type DriveFile } from "@/lib/suite/drive";
import { meetDisplayName, meetPeerId, newMeetCode, normalizeMeetCode, pruneRemotes, remoteName, MEET_MESH_LIMIT } from "@/lib/meet/room";
import { P2PRoom, type PeerInfo } from "@/lib/multiplayer/p2p";
import { saveFile } from "@/lib/save-file";

const BUTTON = "inline-flex h-11 items-center gap-2 border border-line px-4 text-sm hover:border-ink disabled:opacity-40";
const INPUT = "h-11 min-w-0 flex-1 border border-line bg-transparent px-3 text-sm outline-none";

function PanelHeader({ label, title, note }: { label: string; title: string; note: string }) {
  return (
    <>
      <p className="font-mono text-xs uppercase tracking-wide text-muted">{label}</p>
      <h2 className="mt-3 text-4xl tracking-tight">{title}</h2>
      <p className="mt-3 max-w-lg text-muted">{note}</p>
    </>
  );
}

// ---------------------------------------------------------------------------
// Cumulus Docs
// ---------------------------------------------------------------------------

export function DocsPanel({
  docs,
  onChange,
}: {
  docs: SuiteDoc[];
  /** Every edit: the whole sanitized list, saved with the mailbox settings. */
  onChange: (docs: SuiteDoc[]) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const open = docs.find((doc) => doc.id === openId) ?? null;
  // The body commits after a pause in typing, not on every keystroke: each
  // commit is a mailbox save (store.ts schedulePush).
  const [bodyDraft, setBodyDraft] = useState<string | null>(null);
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The edit waiting for its pause, and the newest list and callback: a commit always applies to
  // the latest documents (a title saved meanwhile is kept), and one still waiting when the editor
  // closes or the view unmounts is saved instead of dropped.
  const pending = useRef<{ id: string; body: string } | null>(null);
  const latest = useRef({ docs, onChange });
  latest.current = { docs, onChange };
  const flush = useCallback(() => {
    if (commitTimer.current) clearTimeout(commitTimer.current);
    commitTimer.current = null;
    const edit = pending.current;
    pending.current = null;
    if (edit) latest.current.onChange(withDocBody(latest.current.docs, edit.id, edit.body));
  }, []);
  useEffect(() => {
    setBodyDraft(null);
    return flush;
  }, [openId, flush]);

  if (open) {
    const doc = open;
    const editBody = (value: string) => {
      setBodyDraft(value);
      pending.current = { id: doc.id, body: value };
      if (commitTimer.current) clearTimeout(commitTimer.current);
      commitTimer.current = setTimeout(() => {
        setBodyDraft(null);
        flush();
      }, 800);
    };
    const closeEditor = () => {
      flush();
      setBodyDraft(null);
      setOpenId(null);
    };
    return (
      <div className="aux-pane overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col px-5 py-8 md:px-8">
          <button type="button" className="inline-flex h-11 w-fit items-center gap-2 border border-line px-4 text-sm hover:border-ink" onClick={closeEditor}>
            <ArrowLeft className="size-4" /> Documents
          </button>
          <input
            key={doc.id}
            className="mt-6 w-full border border-line bg-transparent px-3 py-2 text-2xl tracking-tight outline-none"
            defaultValue={doc.title}
            maxLength={200}
            aria-label="Document title"
            onBlur={(event) => {
              const title = event.target.value.trim();
              // An emptied title is not saved; the field shows the stored one again.
              if (!title) event.target.value = doc.title;
              if (!title || title === doc.title) return;
              // A body edit still waiting goes in with the title, so neither save overwrites the other.
              const edit = pending.current?.id === doc.id ? pending.current : null;
              if (edit) {
                if (commitTimer.current) clearTimeout(commitTimer.current);
                commitTimer.current = null;
                pending.current = null;
                setBodyDraft(null);
              }
              const base = edit ? withDocBody(docs, doc.id, edit.body) : docs;
              onChange(withDocTitle(base, doc.id, title));
            }}
          />
          <p className="mt-2 font-mono text-xs text-muted">
            {wordCount(bodyDraft ?? doc.body)} words · {commitTimer.current || bodyDraft !== null ? "saving…" : `edited ${new Date(doc.at).toLocaleString()}`}
          </p>
          <textarea
            className="mt-4 min-h-[50vh] w-full flex-1 resize-y border border-line bg-transparent p-4 text-sm leading-relaxed outline-none"
            value={bodyDraft ?? doc.body}
            maxLength={MAX_DOC_BODY}
            aria-label="Document body"
            placeholder="Write here. The document is sealed with this mailbox."
            onChange={(event) => editBody(event.target.value)}
          />
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                if (commitTimer.current) clearTimeout(commitTimer.current);
                commitTimer.current = null;
                pending.current = null;
                setBodyDraft(null);
                onChange(docs.filter((item) => item.id !== doc.id));
                setOpenId(null);
              }}
            >
              <Trash2 className="size-4" /> Delete
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="aux-pane overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-5 py-8 md:px-8">
        <PanelHeader label="Docs" title="Documents" note="Plain-text documents sealed with this mailbox, like the calendar. Nothing here is scanned or read by the server." />
        <form
          className="mt-8 flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canAddDoc(docs)) return;
            const title = draftTitle.trim();
            const doc = newDoc(title);
            onChange([...docs, doc]);
            setDraftTitle("");
            setOpenId(doc.id);
          }}
        >
          <input className={INPUT} value={draftTitle} maxLength={200} aria-label="New document title" placeholder="New document title" onChange={(event) => setDraftTitle(event.target.value)} />
          <button type="submit" className={BUTTON} disabled={!canAddDoc(docs)} title={canAddDoc(docs) ? undefined : `Up to ${MAX_DOCS} documents. Delete one to make room.`}>
            <Plus className="size-4" /> New document
          </button>
        </form>
        <ul className="mt-8">
          {sortDocs(docs).length === 0 ? <li className="border-t border-line py-6 text-sm text-muted">No documents yet.</li> : null}
          {sortDocs(docs).map((doc) => (
            <li key={doc.id} className="flex items-start justify-between gap-4 border-t border-line py-5">
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setOpenId(doc.id)}>
                <span className="flex items-center gap-2 text-lg tracking-tight">
                  <FileText className="size-4 text-muted" /> {doc.title}
                </span>
                <span className="mt-1 block truncate text-sm text-muted">{docExcerpt(doc.body) || "Empty document"}</span>
                <span className="mt-1 block font-mono text-xs text-muted">{wordCount(doc.body)} words · {new Date(doc.at).toLocaleDateString()}</span>
              </button>
              <button
                type="button"
                className="grid size-11 place-items-center hover:text-accent"
                aria-label={`Delete ${doc.title}`}
                onClick={() => onChange(docs.filter((item) => item.id !== doc.id))}
              >
                <Trash2 className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Cumulus Sheets
// ---------------------------------------------------------------------------

const GRID_ROWS = 30;
const GRID_COLS = 8;

function SheetGrid({ sheet, onCells }: { sheet: SuiteSheet; onCells: (cells: Record<string, string>) => void }) {
  const values = useMemo(() => evaluateSheet(sheet.cells), [sheet.cells]);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  // The grid grows to every used cell and to the one being edited, so Enter on row 30 reaches row 31.
  const { cols, rows } = gridExtent([...Object.keys(sheet.cells), ...(editing ? [editing] : [])], GRID_COLS, GRID_ROWS);

  const cellInput = useRef<HTMLInputElement | null>(null);
  // Escape cancels. Some browsers fire blur when the input is removed, which must not save what Escape dropped.
  const cancelled = useRef(false);
  const commit = (key: string, next: string | null = null, fromBlur = false) => {
    // Skip the save when nothing changed: a blur after Enter or Tab would otherwise write twice.
    if (draft !== (sheet.cells[key] ?? "")) {
      const updated = withCell(sheet, key, draft);
      if (updated === sheet) {
        // Past MAX_CELLS the cell is refused. On Enter or Tab the typing stays on screen with the browser's
        // own note saying why (in the interface language); leaving the cell gives it up, as Escape does.
        const input = cellInput.current;
        if (fromBlur || !input) {
          setEditing(null);
          return;
        }
        const message = `Up to ${MAX_CELLS} filled cells in a sheet. Clear one to make room.`;
        void import("@/i18n/start.js")
          .then(({ i18n }) => i18n.lookup(message) ?? message)
          .catch(() => message)
          .then((text) => {
            input.setCustomValidity(text);
            input.reportValidity();
          });
        return;
      }
      onCells(updated.cells);
    }
    if (next && next !== key) {
      setEditing(next);
      setDraft(sheet.cells[next] ?? "");
    } else {
      setEditing(null);
    }
  };
  return (
    <div className="mt-4 overflow-x-auto border border-line">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr>
            <th className="sticky left-0 z-10 w-10 border-b border-r border-line bg-paper px-2 py-1 font-mono text-xs text-muted" />
            {Array.from({ length: cols }, (_, index) => (
              <th key={index} className="min-w-24 border-b border-r border-line bg-paper px-2 py-1 text-center font-mono text-xs text-muted">
                {columnLabel(index)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: rows }, (_, row) => (
            <tr key={row}>
              <th className="sticky left-0 z-10 border-b border-r border-line bg-paper px-2 py-1 text-center font-mono text-xs text-muted">{row + 1}</th>
              {Array.from({ length: cols }, (_, col) => {
                const key = `${columnLabel(col)}${row + 1}`;
                const isEditing = editing === key;
                return (
                  <td key={key} className="border-b border-r border-line p-0">
                    {isEditing ? (
                      <input
                        autoFocus
                        ref={cellInput}
                        className="h-9 w-full min-w-24 bg-transparent px-2 font-mono text-xs outline-none"
                        value={draft}
                        maxLength={MAX_CELL_TEXT}
                        aria-label={`Cell ${key}`}
                        onChange={(event) => {
                          event.target.setCustomValidity("");
                          setDraft(event.target.value);
                        }}
                        onBlur={() => {
                          if (cancelled.current) return;
                          if (editing === key) commit(key, null, true);
                        }}
                        onKeyDown={(event) => {
                          // Like the big spreadsheets: Enter moves down, Tab right, Shift goes back.
                          if (event.key === "Enter") {
                            event.preventDefault();
                            commit(key, moveCell(key, 0, event.shiftKey ? -1 : 1));
                          }
                          if (event.key === "Tab") {
                            event.preventDefault();
                            commit(key, moveCell(key, event.shiftKey ? -1 : 1, 0));
                          }
                          if (event.key === "Escape") {
                            cancelled.current = true;
                            setEditing(null);
                          }
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="h-9 w-full min-w-24 px-2 text-left font-mono text-xs"
                        onClick={() => {
                          cancelled.current = false;
                          setEditing(key);
                          setDraft(sheet.cells[key] ?? "");
                        }}
                      >
                        {values[key] ?? ""}
                      </button>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SheetsPanel({
  sheets,
  onChange,
}: {
  sheets: SuiteSheet[];
  onChange: (sheets: SuiteSheet[]) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const open = sheets.find((sheet) => sheet.id === openId) ?? null;

  if (open) {
    return (
      <div className="aux-pane overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl px-5 py-8 md:px-8">
          <button type="button" className="inline-flex h-11 w-fit items-center gap-2 border border-line px-4 text-sm hover:border-ink" onClick={() => setOpenId(null)}>
            <ArrowLeft className="size-4" /> Sheets
          </button>
          <input
            key={open.id}
            className="mt-6 w-full border border-line bg-transparent px-3 py-2 text-2xl tracking-tight outline-none"
            defaultValue={open.title}
            maxLength={200}
            aria-label="Sheet title"
            onBlur={(event) => {
              const title = event.target.value.trim();
              if (!title) event.target.value = open.title;
              if (title && title !== open.title) onChange(withSheetTitle(sheets, open.id, title));
            }}
          />
          <p className="mt-2 font-mono text-xs text-muted">
            {Object.keys(open.cells).length} cells · formulas: =SUM(A1:A5), =AVERAGE, =MIN, =MAX, =COUNT, =IF, =ABS, =ROUND, + − × ÷, &amp;, comparisons
          </p>
          <SheetGrid
            sheet={open}
            onCells={(cells) => onChange(sheets.map((sheet) => (sheet.id === open.id ? { ...sheet, cells, at: new Date().toISOString() } : sheet)))}
          />
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                onChange(sheets.filter((sheet) => sheet.id !== open.id));
                setOpenId(null);
              }}
            >
              <Trash2 className="size-4" /> Delete sheet
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="aux-pane overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-5 py-8 md:px-8">
        <PanelHeader label="Sheets" title="Spreadsheets" note="Small sheets sealed with this mailbox. Cells hold text or formulas; everything is evaluated on this device." />
        <form
          className="mt-8 flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canAddSheet(sheets)) return;
            const sheet = newSheet(draftTitle.trim());
            onChange([...sheets, sheet]);
            setDraftTitle("");
            setOpenId(sheet.id);
          }}
        >
          <input className={INPUT} value={draftTitle} maxLength={200} aria-label="New sheet title" placeholder="New sheet title" onChange={(event) => setDraftTitle(event.target.value)} />
          <button type="submit" className={BUTTON} disabled={!canAddSheet(sheets)} title={canAddSheet(sheets) ? undefined : `Up to ${MAX_SHEETS} sheets. Delete one to make room.`}>
            <Plus className="size-4" /> New sheet
          </button>
        </form>
        <ul className="mt-8">
          {sortSheets(sheets).length === 0 ? <li className="border-t border-line py-6 text-sm text-muted">No sheets yet.</li> : null}
          {sortSheets(sheets).map((sheet) => (
            <li key={sheet.id} className="flex items-start justify-between gap-4 border-t border-line py-5">
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setOpenId(sheet.id)}>
                <span className="flex items-center gap-2 text-lg tracking-tight">
                  <Table2 className="size-4 text-muted" /> {sheet.title}
                </span>
                <span className="mt-1 block font-mono text-xs text-muted">{Object.keys(sheet.cells).length} cells · {new Date(sheet.at).toLocaleDateString()}</span>
              </button>
              <button
                type="button"
                className="grid size-11 place-items-center hover:text-accent"
                aria-label={`Delete ${sheet.title}`}
                onClick={() => onChange(sheets.filter((item) => item.id !== sheet.id))}
              >
                <Trash2 className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Cumulus Drive
// ---------------------------------------------------------------------------

type DriveSection = { kind: "folder"; folder: string } | { kind: "starred" } | { kind: "trash" };

export function DrivePanel() {
  const [files, setFiles] = useState<DriveFile[] | null>(null);
  const [section, setSection] = useState<DriveSection>({ kind: "folder", folder: "" });
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      setFiles(await driveList());
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load Drive.");
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (label: string, action: () => Promise<unknown>) => {
    setBusy(true);
    setNotice("");
    try {
      await action();
      await refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : label);
    } finally {
      setBusy(false);
    }
  };

  async function upload(picked: FileList | null) {
    if (!picked?.length) return;
    setBusy(true);
    setNotice("");
    const { send, skipped } = planDriveUpload(Array.from(picked));
    const problems = [...skipped];
    try {
      // One failed file (quota, size, network) does not stop the rest of the pick.
      for (const file of send) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          await driveUpload({
            data: {
              name: file.name,
              folder: section.kind === "folder" ? section.folder : "",
              contentType: file.type,
              dataBase64: bytesToBase64(bytes),
            },
          });
        } catch (error) {
          problems.push(`${file.name}: ${error instanceof Error ? error.message : "Upload failed."}`);
        }
      }
      await refresh();
    } finally {
      if (problems.length) setNotice(problems.join(" "));
      setBusy(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function download(file: DriveFile) {
    try {
      const got = await driveDownload({ data: { fileId: file.id } });
      const bytes = base64ToBytes(got.dataBase64);
      saveFile(new Blob([bytes.buffer as ArrayBuffer], { type: got.contentType }), got.name);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Download failed.");
    }
  }

  const live = (files ?? []).filter((file) => !file.trashed);
  // Folder rows show as folder entries (driveFolders), not as files to download.
  const isFile = (file: DriveFile) => file.contentType !== FOLDER_TYPE;
  const shown =
    section.kind === "trash"
      ? (files ?? []).filter((file) => file.trashed)
      : section.kind === "starred"
        ? live.filter((file) => file.starred)
        : live.filter((file) => isFile(file) && file.folder === section.folder);
  const usage = driveUsage(files ?? []);
  const sections: Array<{ key: DriveSection; label: string; icon: typeof Folder }> = [
    { key: { kind: "folder", folder: "" }, label: "My Drive", icon: Folder },
    { key: { kind: "starred" }, label: "Starred", icon: Star },
    { key: { kind: "trash" }, label: "Trash", icon: Trash2 },
  ];

  return (
    <div className="aux-pane overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-5 py-8 md:px-8">
        <PanelHeader label="Drive" title="Files" note="Files stored with this mailbox, sealed in the same storage as attachments and counted in the same quota." />
        <nav className="mt-6 flex gap-2" aria-label="Drive sections">
          {sections.map((item) => {
            const selected = item.key.kind === section.kind && (item.key.kind !== "folder" || section.kind === "folder" && item.key.folder === section.folder);
            return (
              <button
                key={item.label}
                type="button"
                onClick={() => setSection(item.key)}
                className={`inline-flex h-11 items-center gap-2 border px-4 text-sm ${selected ? "border-ink text-accent" : "border-line hover:border-ink"}`}
              >
                <item.icon className="size-4" /> {item.label}
              </button>
            );
          })}
        </nav>

        {section.kind === "folder" && section.folder ? (
          <nav className="mt-4 flex flex-wrap items-center gap-1 font-mono text-xs text-muted" aria-label="Breadcrumb">
            {folderCrumbs(section.folder).map((crumb) => (
              <button key={crumb.folder} type="button" className="underline decoration-line hover:text-ink" onClick={() => setSection({ kind: "folder", folder: crumb.folder })}>
                {crumb.label}
              </button>
            ))}
          </nav>
        ) : null}

        {section.kind === "trash" ? (
          <div className="mt-4">
            <button type="button" className={BUTTON} disabled={busy} onClick={() => void run("Could not empty the trash.", () => driveEmptyTrash())}>
              <Trash2 className="size-4" /> Empty trash
            </button>
          </div>
        ) : null}

        <div className="mt-6 flex flex-wrap items-center gap-2">
          <input ref={fileInput} type="file" multiple className="hidden" aria-label="Upload files" onChange={(event) => void upload(event.target.files)} />
          <button type="button" className={BUTTON} disabled={busy} onClick={() => fileInput.current?.click()}>
            <Upload className="size-4" /> Upload
          </button>
          {section.kind === "folder" ? (
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() => {
                const name = window.prompt("New folder name");
                if (!name?.trim()) return;
                const folder = [...(section.folder ? section.folder.split("/") : []), name.trim().slice(0, 60)].join("/");
                void run("Could not create the folder.", async () => {
                  // Stored as a folder row (drive-store.ts createDriveFolder), so it survives a reload empty.
                  await driveCreateFolder({ data: { path: folder } });
                  setSection({ kind: "folder", folder });
                });
              }}
            >
              <Plus className="size-4" /> New folder
            </button>
          ) : null}
          <p className="font-mono text-xs text-muted">{usage.count} files · {driveSizeLabel(usage.bytes)}</p>
        </div>
        {notice ? (
          <p role="alert" className="mt-3 text-sm text-muted">
            {notice}
          </p>
        ) : null}

        <ul className="mt-6">
          {section.kind === "folder"
            ? driveFolders(live)
                .filter((folder) => folder.startsWith(section.folder ? `${section.folder}/` : "") && folder !== section.folder)
                .map((folder) => {
                  const label = folder.slice(section.folder ? section.folder.length + 1 : 0);
                  if (!label || label.includes("/")) return null;
                  return (
                    <li key={folder} className="border-t border-line py-4">
                      <button type="button" className="flex w-full items-center gap-3 text-left text-sm" onClick={() => setSection({ kind: "folder", folder })}>
                        <Folder className="size-4 text-muted" /> {label}
                      </button>
                    </li>
                  );
                })
            : null}
          {shown.length === 0 ? <li className="border-t border-line py-6 text-sm text-muted">Nothing here yet.</li> : null}
          {sortDriveRows(shown).map((file) => (
            <li key={file.id} className="flex flex-wrap items-center gap-3 border-t border-line py-4">
              <div className="min-w-0 flex-1">
                {renaming === file.id ? (
                  <form
                    className="flex gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      // An empty name would be stored as "file"; leave the name as it was instead.
                      if (renameValue.trim() && renameValue.trim() !== file.name) {
                        void run("Could not rename.", () => driveUpdate({ data: { fileId: file.id, name: renameValue } }));
                      }
                      setRenaming(null);
                    }}
                  >
                    <input className={INPUT} autoFocus value={renameValue} maxLength={180} aria-label={`Rename ${file.name}`} onChange={(event) => setRenameValue(event.target.value)} />
                    <button type="submit" className={BUTTON}>Save</button>
                    <button type="button" className={BUTTON} onClick={() => setRenaming(null)} aria-label="Cancel rename">
                      <X className="size-4" />
                    </button>
                  </form>
                ) : (
                  <>
                    <p className="truncate text-sm">{file.name}</p>
                    <p className="mt-1 font-mono text-xs text-muted">
                      {driveSizeLabel(file.size)} · {file.contentType === FOLDER_TYPE ? "Folder" : file.contentType} · {file.folder || "My Drive"} · {new Date(file.at).toLocaleDateString()}
                    </p>
                  </>
                )}
              </div>
              {renaming !== file.id ? (
                <div className="flex items-center">
                  <button type="button" className="grid size-11 place-items-center hover:text-accent" aria-label={file.starred ? `Unstar ${file.name}` : `Star ${file.name}`} onClick={() => void run("Could not update.", () => driveUpdate({ data: { fileId: file.id, starred: !file.starred } }))}>
                    <Star className={`size-4 ${file.starred ? "text-accent" : "text-muted"}`} />
                  </button>
                  <button type="button" className="grid size-11 place-items-center text-muted hover:text-ink" aria-label={`Rename ${file.name}`} onClick={() => { setRenaming(file.id); setRenameValue(file.name); }}>
                    <FileText className="size-4" />
                  </button>
                  <button type="button" className="grid size-11 place-items-center text-muted hover:text-ink" aria-label={`Download ${file.name}`} onClick={() => void download(file)}>
                    <Copy className="size-4" />
                  </button>
                  {file.trashed ? (
                    <>
                      <button type="button" className="grid size-11 place-items-center text-muted hover:text-ink" aria-label={`Restore ${file.name}`} onClick={() => void run("Could not restore.", () => driveUpdate({ data: { fileId: file.id, trashed: false } }))}>
                        <ArrowLeft className="size-4" />
                      </button>
                      <button type="button" className="grid size-11 place-items-center text-muted hover:text-ink" aria-label={`Delete ${file.name} for good`} onClick={() => void run("Could not delete.", () => driveDelete({ data: { fileId: file.id } }))}>
                        <Trash2 className="size-4" />
                      </button>
                    </>
                  ) : (
                    <button type="button" className="grid size-11 place-items-center text-muted hover:text-ink" aria-label={`Move ${file.name} to trash`} onClick={() => void run("Could not move to trash.", () => driveUpdate({ data: { fileId: file.id, trashed: true } }))}>
                      <Trash2 className="size-4" />
                    </button>
                  )}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Cumulus Meet
// ---------------------------------------------------------------------------

type RemoteStream = { peerId: string; name: string; stream: MediaStream; connected: boolean };

export function MeetPanel({ displayName }: { displayName: string }) {
  const [stage, setStage] = useState<"lobby" | "meeting">("lobby");
  const [code, setCode] = useState("");
  const [joinValue, setJoinValue] = useState("");
  const [notice, setNotice] = useState("");
  const [muted, setMuted] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const [remoteVersion, setRemoteVersion] = useState(0);
  const roomRef = useRef<P2PRoom | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteRef = useRef<Map<string, { name: string; stream: MediaStream; connected: boolean }>>(new Map());
  // Names each device announced over the mesh, kept apart from the tiles: a hello can arrive before
  // the first media track, and a tile made later still shows the right name.
  const namesRef = useRef<Map<string, string>>(new Map());
  const startingRef = useRef(false);
  const remoteVideoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());

  const attachRemote = useCallback(() => {
    for (const [peerId, entry] of remoteRef.current) {
      const video = remoteVideoRefs.current.get(peerId);
      if (video && video.srcObject !== entry.stream) video.srcObject = entry.stream;
    }
  }, []);
  useEffect(() => {
    attachRemote();
  }, [remoteVersion, attachRemote]);

  const stop = useCallback(() => {
    roomRef.current?.close();
    roomRef.current = null;
    for (const track of localStreamRef.current?.getTracks() ?? []) track.stop();
    localStreamRef.current = null;
    remoteRef.current.clear();
    remoteVideoRefs.current.clear();
    namesRef.current.clear();
    setPeers([]);
    // The next meeting starts with a live microphone and camera (new tracks), so the toggles do too.
    setMuted(false);
    setCameraOff(false);
    setStage("lobby");
    setCode("");
  }, []);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stop();
    };
  }, [stop]);

  async function start(room: string) {
    // A second click while the camera prompt is open would open a second room and leak its stream.
    if (startingRef.current || roomRef.current) return;
    startingRef.current = true;
    setNotice("");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
    } catch {
      setNotice("Camera and microphone are not available. Check the browser's permission for this site.");
      return;
    } finally {
      startingRef.current = false;
    }
    if (!mountedRef.current) {
      // The view closed while the permission prompt was open: release the camera at once.
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    localStreamRef.current = stream;
    const name = meetDisplayName(displayName);
    const selfId = meetPeerId();
    const roomInstance = new P2PRoom({
      room,
      selfId,
      name,
      media: stream,
      onPeersChanged: (list) => {
        setPeers(list);
        // A device that left the roster takes its tile with it.
        const alive = list.map((peer) => peer.id);
        pruneRemotes(namesRef.current, alive);
        if (pruneRemotes(remoteRef.current, alive)) setRemoteVersion((version) => version + 1);
        // The roster carries ids; names travel over the encrypted-by-peer channel.
        roomInstance.send({ meet: "hello", name });
      },
      onMessage: (from, data) => {
        const message = data as { meet?: unknown; name?: unknown } | null;
        if (message?.meet !== "hello" || typeof message.name !== "string") return;
        const clean = meetDisplayName(message.name);
        namesRef.current.set(from, clean);
        const entry = remoteRef.current.get(from);
        if (!entry || entry.name === clean) return;
        remoteRef.current.set(from, { ...entry, name: clean });
        setRemoteVersion((version) => version + 1);
      },
      onRefused: (status) => {
        if (roomRef.current !== roomInstance) return;
        stop();
        setNotice(status === 409 ? "The meeting is full." : status === 401 ? "Sign in again to join the meeting." : "You cannot join this meeting.");
      },
      onTrack: (from, event) => {
        const rosterName = roomInstance.peerList().find((peer) => peer.id === from)?.name;
        const entry = remoteRef.current.get(from) ?? { name: remoteName(namesRef.current.get(from), rosterName), stream: new MediaStream(), connected: true };
        // A renegotiated pair sends a fresh track of the same kind; the stale one would hold the tile.
        for (const old of entry.stream.getTracks()) if (old.kind === event.track.kind && old.id !== event.track.id) entry.stream.removeTrack(old);
        if (!entry.stream.getTrackById(event.track.id)) entry.stream.addTrack(event.track);
        remoteRef.current.set(from, entry);
        setRemoteVersion((version) => version + 1);
      },
    });
    roomRef.current = roomInstance;
    setCode(room);
    setStage("meeting");
    await roomInstance.join();
  }

  const remotes: RemoteStream[] = [...remoteRef.current].map(([peerId, entry]) => ({ peerId, ...entry }));

  if (stage === "lobby") {
    return (
      <div className="aux-pane overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-5 py-8 md:px-8">
          <PanelHeader label="Meet" title="Meetings" note="Small video meetings, device to device. The server matches the devices and never sees or hears the meeting." />
          <div className="mt-8 flex gap-2 border-t border-line pt-6">
            <button type="button" className={BUTTON} onClick={() => void start(newMeetCode())}>
              <Video className="size-4" /> New meeting
            </button>
          </div>
          <form
            className="mt-6 flex gap-2 border-t border-line pt-6"
            onSubmit={(event) => {
              event.preventDefault();
              const room = normalizeMeetCode(joinValue);
              if (!room) {
                setNotice("That does not look like a meeting code.");
                return;
              }
              void start(room);
            }}
          >
            <input className={`${INPUT} font-mono`} value={joinValue} maxLength={20} aria-label="Meeting code" placeholder="abc-defg-hij" onChange={(event) => setJoinValue(event.target.value)} />
            <button type="submit" className={BUTTON}>Join</button>
          </form>
          {notice ? (
            <p role="alert" className="mt-4 text-sm text-muted">
              {notice}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="aux-pane overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-5 py-8 md:px-8">
        <p className="font-mono text-xs uppercase tracking-wide text-muted">Meet</p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <h2 className="text-4xl tracking-tight font-mono">{code}</h2>
          <button
            type="button"
            className={BUTTON}
            onClick={() => void navigator.clipboard?.writeText(code).then(() => setNotice("Meeting code copied."))}
          >
            <Copy className="size-4" /> Copy code
          </button>
        </div>
        <p className="mt-3 text-sm text-muted">
          Share the code; the others join from this view. {peers.length + 1} device{peers.length === 0 ? "" : "s"} in the meeting
          {peers.length + 1 > MEET_MESH_LIMIT ? " — past six devices audio may suffer on a mesh." : "."}
        </p>
        {notice ? (
          <p role="status" className="mt-2 text-sm text-muted">
            {notice}
          </p>
        ) : null}
        <div className="mt-6 grid gap-4 md:grid-cols-2">
          <figure className="border border-line">
            <video
              autoPlay
              playsInline
              muted
              className="aspect-video w-full bg-ink object-cover"
              ref={(element) => {
                if (element && localStreamRef.current && element.srcObject !== localStreamRef.current) {
                  element.srcObject = localStreamRef.current;
                }
              }}
            />
            <figcaption className="px-3 py-2 font-mono text-xs text-muted">{meetDisplayName(displayName)} (you){muted ? " · muted" : ""}{cameraOff ? " · camera off" : ""}</figcaption>
          </figure>
          {remotes.map((remote) => (
            <figure key={remote.peerId} className="border border-line">
              <video
                autoPlay
                playsInline
                className="aspect-video w-full bg-ink object-cover"
                ref={(element) => {
                  if (element) {
                    remoteVideoRefs.current.set(remote.peerId, element);
                    if (element.srcObject !== remote.stream) element.srcObject = remote.stream;
                  } else {
                    remoteVideoRefs.current.delete(remote.peerId);
                  }
                }}
              />
              <figcaption className="px-3 py-2 font-mono text-xs text-muted">{remote.name}</figcaption>
            </figure>
          ))}
        </div>
        <div className="mt-6 flex gap-2">
          <button
            type="button"
            className={BUTTON}
            onClick={() => {
              const next = !muted;
              for (const track of localStreamRef.current?.getAudioTracks() ?? []) track.enabled = !next;
              setMuted(next);
            }}
          >
            {muted ? <MicOff className="size-4" /> : <Mic className="size-4" />} {muted ? "Unmute" : "Mute"}
          </button>
          <button
            type="button"
            className={BUTTON}
            onClick={() => {
              const next = !cameraOff;
              for (const track of localStreamRef.current?.getVideoTracks() ?? []) track.enabled = !next;
              setCameraOff(next);
            }}
          >
            {cameraOff ? <VideoOff className="size-4" /> : <Video className="size-4" />} {cameraOff ? "Camera on" : "Camera off"}
          </button>
          <button type="button" className={BUTTON} onClick={stop}>
            <X className="size-4" /> Leave
          </button>
        </div>
      </div>
    </div>
  );
}
