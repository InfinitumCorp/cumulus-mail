/**
 * Cumulus Meet: room codes and roster rules for the meeting view. The media
 * itself runs through the full-mesh P2PRoom in src/lib/multiplayer/p2p.ts,
 * signaled by /api/rtc; nothing here touches the network.
 */

/** Google Meet-style code: three groups of lowercase letters, `abc-defg-hij`. */
const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz";

export function newMeetCode(random: (bytes: Uint8Array) => Uint8Array = crypto.getRandomValues.bind(crypto)): string {
  const bytes = new Uint8Array(10);
  random(bytes);
  const letters = [...bytes].map((byte) => ALPHABET[byte % 26]);
  return `${letters.slice(0, 3).join("")}-${letters.slice(3, 7).join("")}-${letters.slice(7).join("")}`;
}

/** What the join field accepts: the code with any spacing or case, regrouped. */
export function normalizeMeetCode(value: string): string {
  const letters = value.toLowerCase().replace(/[^a-z]/g, "");
  if (letters.length !== 10) return "";
  return `${letters.slice(0, 3)}-${letters.slice(3, 7)}-${letters.slice(7)}`;
}

export function isValidMeetCode(value: string): boolean {
  return MEET_CODE.test(value);
}

/** A short id for this device in one room; the roster shows names, not ids. */
export function meetPeerId(random: (bytes: Uint8Array) => Uint8Array = crypto.getRandomValues.bind(crypto)): string {
  const bytes = new Uint8Array(8);
  random(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A display name for the roster: the mailbox's own name when it has one,
 * otherwise "Guest". Never the email address — a meeting can be joined from a
 * share link, and the roster is visible to every other member.
 */
export function meetDisplayName(name: string | undefined): string {
  const clean = String(name ?? "").replace(/[\r\n\t]/g, " ").trim().slice(0, 60);
  return clean || "Guest";
}

/** Mesh calls stay small: past this many devices the view warns audio may suffer. */
export const MEET_MESH_LIMIT = 6;

/**
 * Drop the tiles of devices that left: the mesh closes their connection when the
 * roster stops listing them, and their stream would otherwise stay on screen frozen.
 * Returns true when anything was removed.
 */
export function pruneRemotes<T>(remotes: Map<string, T>, alive: Iterable<string>): boolean {
  const keep = new Set(alive);
  let changed = false;
  for (const id of [...remotes.keys()]) {
    if (!keep.has(id)) {
      remotes.delete(id);
      changed = true;
    }
  }
  return changed;
}

/**
 * The name a tile shows: the one the device announced over the mesh, else the roster's,
 * else "Guest" — never the raw device id.
 */
export function remoteName(announced: string | undefined, roster: string | undefined): string {
  return meetDisplayName(announced || roster);
}
