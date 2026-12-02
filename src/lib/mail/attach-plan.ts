/** Largest file the composer attaches; the server cap on one attachment is the same. */
export const MAX_ATTACH_FILE = 25 * 1024 * 1024;
/** Most files on one message. */
export const MAX_ATTACH_FILES = 8;

export type AttachPlan = { take: number[]; note: string };

/**
 * Which picked files the composer attaches, in order, and what to tell the person about the rest.
 * A file over 25 MB is refused, not turned into a link: Cumulus://Cloud share links expire within
 * 15 minutes, so a link in mail would be dead before it is read, and the older placeholder link
 * pointed at nothing and never reached the recipients.
 */
/** `note:` keys so scripts/i18n-extract.mjs picks them up for the Russian catalog. */
const NOTES = {
  tooLarge: { note: "Files over 25 MB were not attached. Share large files from Cumulus://Cloud instead." },
  full: { note: "Eight files is the limit on a message." },
  both: { note: "Files over 25 MB were not attached, and eight files is the limit on a message." },
};
export const NOTE_TOO_LARGE = NOTES.tooLarge.note;
export const NOTE_FULL = NOTES.full.note;
export const NOTE_BOTH = NOTES.both.note;

export function planAttachments(files: ReadonlyArray<{ name: string; size: number }>, already: number): AttachPlan {
  const take: number[] = [];
  let tooLarge = false;
  let full = false;
  files.forEach((file, index) => {
    if (file.size > MAX_ATTACH_FILE) {
      tooLarge = true;
      return;
    }
    if (already + take.length >= MAX_ATTACH_FILES) {
      full = true;
      return;
    }
    take.push(index);
  });
  // Whole fixed sentences: the interface translator matches rendered text exactly.
  const note = tooLarge && full ? NOTE_BOTH : tooLarge ? NOTE_TOO_LARGE : full ? NOTE_FULL : "";
  return { take, note };
}
