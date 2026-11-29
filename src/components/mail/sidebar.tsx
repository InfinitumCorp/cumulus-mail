import { useState, type FormEvent } from "react";
import { FirmSuite } from "@/lib/firm/FirmSuite";
import {
  Archive,
  Check,
  ArrowUpRight,
  CalendarDays,
  Clock,
  FileText,
  Folder,
  FolderPlus,
  HardDrive,
  Inbox,
  Pencil,
  ListTodo,
  Send,
  ShieldAlert,
  Star,
  Table2,
  Trash2,
  Users,
  Video,
  X,
} from "lucide-react";
import { ME, BOXES, type BoxId, type CustomFolder, type CustomFolderId, type SystemFolderId, type ViewId } from "@/lib/mail/model";
import { draftCount, quota, unreadInBox } from "@/lib/mail/logic";
import type { MailMessage } from "@/lib/mail/model";
import type { MailProfile } from "@/lib/mail/snapshot";

const ICONS = {
  inbox: Inbox,
  snoozed: Clock,
  outbox: ArrowUpRight,
  starred: Star,
  sent: Send,
  drafts: FileText,
  archive: Archive,
  trash: Trash2,
  quarantine: ShieldAlert,
} as const;

type Props = {
  open: boolean;
  view: ViewId;
  box: BoxId;
  messages: MailMessage[];
  me?: MailProfile;
  openTasks: number;
  onClose: () => void;
  onView: (view: ViewId) => void;
  onBox: (box: BoxId) => void;
  onAccount: () => void;
  folders?: CustomFolder[];
  /** Each returns an error message, or null on success. */
  onCreateFolder?: (name: string) => string | null;
  onRenameFolder?: (id: CustomFolderId, name: string) => string | null;
  onDeleteFolder?: (id: CustomFolderId) => void;
};

type Editing = { mode: "new" } | { mode: "rename"; id: CustomFolderId } | null;

export function Sidebar({
  open,
  view,
  box,
  messages,
  me = ME,
  openTasks,
  onClose,
  onView,
  onBox,
  onAccount,
  folders = [],
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
}: Props) {
  const used = quota(messages, me.quotaGb, me.usedBytes);
  const [editing, setEditing] = useState<Editing>(null);
  const [draftName, setDraftName] = useState("");
  const [folderError, setFolderError] = useState("");

  function startEdit(next: Editing, name = "") {
    setEditing(next);
    setDraftName(name);
    setFolderError("");
  }

  function submitFolder(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    const error =
      editing.mode === "new" ? onCreateFolder?.(draftName) ?? null : onRenameFolder?.(editing.id, draftName) ?? null;
    if (error) {
      setFolderError(error);
      return;
    }
    startEdit(null);
  }

  const folderForm = (label: string) => (
    <form onSubmit={submitFolder} className="flex flex-col border-l-2 border-accent px-4 py-2">
      <div className="flex items-center gap-2">
        <input
          autoFocus
          value={draftName}
          maxLength={60}
          onChange={(event) => setDraftName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") startEdit(null);
          }}
          aria-label={label}
          placeholder="Folder name"
          className="h-11 min-w-0 flex-1 border border-line bg-transparent px-2 text-sm md:h-9"
        />
        <button type="submit" className="grid size-11 place-items-center md:size-9 hover:text-accent" aria-label={`${label}: save`}>
          <Check className="size-4" />
        </button>
        <button type="button" className="grid size-11 place-items-center md:size-9 hover:text-accent" onClick={() => startEdit(null)} aria-label={`${label}: cancel`}>
          <X className="size-4" />
        </button>
      </div>
      {folderError ? (
        <p role="alert" className="mt-1 text-xs text-muted">
          {folderError}
        </p>
      ) : null}
    </form>
  );
  const views: { id: ViewId; label: string; count?: number }[] = [
    { id: "mail", label: "Mail" },
    { id: "calendar", label: "Calendar" },
    { id: "contacts", label: "Contacts" },
    { id: "tasks", label: "Architect", count: openTasks },
    { id: "drive", label: "Drive" },
    { id: "docs", label: "Docs" },
    { id: "sheets", label: "Sheets" },
    { id: "meet", label: "Meet" },
  ];
  const VIEW_ICONS: Record<ViewId, typeof Inbox> = {
    mail: Inbox,
    calendar: CalendarDays,
    contacts: Users,
    tasks: ListTodo,
    drive: HardDrive,
    docs: FileText,
    sheets: Table2,
    meet: Video,
  };

  return (
    <aside className="nav-pane" data-open={open ? "true" : "false"} aria-label="Mailbox">
      <div className="flex items-center justify-between px-4 py-3 md:hidden">
        <p className="font-mono text-xs uppercase tracking-wide text-muted">Folders</p>
        <button type="button" className="grid size-11 place-items-center" onClick={onClose} aria-label="Close folders">
          <X className="size-4" />
        </button>
      </div>
      <nav className="flex flex-col border-b border-line" aria-label="Cumulus">
        {views.map((item) => {
          const Icon = VIEW_ICONS[item.id];
          const selected = view === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onView(item.id)}
              className={`flex h-12 items-center gap-3 border-l-2 px-4 text-left text-sm ${selected ? "border-accent text-accent" : "border-transparent text-muted hover:text-ink"}`}
            >
              <Icon className="size-4" />
              <span className="flex-1">{item.label}</span>
              {item.count ? <span className="font-mono text-xs">{item.count}</span> : null}
            </button>
          );
        })}
      </nav>
      {view === "mail" ? (
        <nav className="flex flex-col" aria-label="Folders">
          {BOXES.map((item) => {
            const Icon = ICONS[item.id as SystemFolderId | "starred" | "outbox" | "snoozed"];
            const count = item.id === "drafts" ? draftCount(messages) : unreadInBox(messages, item.id);
            const selected = box === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onBox(item.id)}
                aria-current={selected ? "page" : undefined}
                className={`flex h-12 items-center gap-3 border-l-2 px-4 text-left text-sm ${selected ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink"}`}
              >
                <Icon className="size-4" />
                <span className="flex-1">{item.label}</span>
                {count > 0 ? <span className="font-mono text-xs text-ink">{count}</span> : null}
              </button>
            );
          })}
          {folders.map((folder) => {
            if (editing?.mode === "rename" && editing.id === folder.id) {
              return <div key={folder.id}>{folderForm(`Rename ${folder.name}`)}</div>;
            }
            const count = unreadInBox(messages, folder.id);
            const selected = box === folder.id;
            return (
              <div
                key={folder.id}
                className={`group flex h-12 items-center border-l-2 ${selected ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink"}`}
              >
                <button
                  type="button"
                  onClick={() => onBox(folder.id)}
                  aria-current={selected ? "page" : undefined}
                  className="flex h-12 min-w-0 flex-1 items-center gap-3 px-4 text-left text-sm"
                >
                  <Folder className="size-4 shrink-0" />
                  <span className="flex-1 truncate">{folder.name}</span>
                  {count > 0 ? <span className="pr-1 font-mono text-xs text-ink">{count}</span> : null}
                </button>
                {onRenameFolder ? (
                  <button
                    type="button"
                    className={`grid size-11 place-items-center md:size-9 hover:text-accent ${selected ? "" : "md:hidden md:group-hover:grid md:group-focus-within:grid"}`}
                    onClick={() => startEdit({ mode: "rename", id: folder.id }, folder.name)}
                    aria-label={`Rename ${folder.name}`}
                  >
                    <Pencil className="size-3.5" />
                  </button>
                ) : null}
                {onDeleteFolder ? (
                  <button
                    type="button"
                    className={`mr-2 grid size-11 place-items-center md:size-9 hover:text-accent ${selected ? "" : "md:hidden md:group-hover:grid md:group-focus-within:grid"}`}
                    onClick={() => onDeleteFolder(folder.id)}
                    aria-label={`Delete ${folder.name}`}
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                ) : null}
              </div>
            );
          })}
          {onCreateFolder ? (
            editing?.mode === "new" ? (
              folderForm("New folder")
            ) : (
              <button
                type="button"
                onClick={() => startEdit({ mode: "new" })}
                className="flex h-12 items-center gap-3 border-l-2 border-transparent px-4 text-left text-sm text-muted hover:text-ink"
              >
                <FolderPlus className="size-4" />
                <span className="flex-1">New folder</span>
              </button>
            )
          ) : null}
        </nav>
      ) : (
        <p className="px-4 py-6 text-sm leading-normal text-muted">
          {view === "calendar"
            ? "Holds that belong to this CID. Spectre can read titles only while you allow it."
            : view === "contacts"
              ? "People already in this mailbox. External addresses leave the encrypted channel."
              : view === "tasks"
                ? "Architect keeps the task. It does not send the mail."
                : view === "drive"
                  ? "Files stored with this mailbox, sealed like attachments and counted in the same quota."
                  : view === "docs"
                    ? "Documents sealed with this mailbox. The server stores them and cannot read them."
                    : view === "sheets"
                      ? "Spreadsheets sealed with this mailbox. Formulas run on this device only."
                      : "Meetings run device to device. The server matches the devices and never sees the call."}
        </p>
      )}
      <div className="mt-auto px-4 pb-4">
        <FirmSuite product="cumulus-mail" compact />
      </div>
      <button type="button" onClick={onAccount} className="w-full border-t border-line px-4 py-4 text-left">
        <span className="block text-sm">{me.name}</span>
        <span className="mt-1 block truncate font-mono text-xs text-muted">{me.email}</span>
        <span className="mt-3 block h-1 bg-line" aria-hidden="true">
          <span className="block h-1 bg-accent" style={{ width: `${used.pct}%` }} />
        </span>
        <span className="mt-2 block text-xs text-muted">{used.label} {used.measured ? "used" : "shared with Drive"}</span>
        {used.warning && (
          <span role="status" className="mt-1 block text-xs text-accent">
            {used.warning === "over"
              ? "Storage is over your plan. Nothing is blocked yet; delete mail or upgrade."
              : "Storage is almost full."}
          </span>
        )}
      </button>
    </aside>
  );
}
