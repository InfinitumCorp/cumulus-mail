/** Evaluates a SEARCH tree over a folder view; text leaves are asked of the server's word index. */
import type { BridgeApi } from "./client.ts";
import type { FolderView } from "./imap-folder.ts";
import { parseSequenceSet } from "./imap-parse.ts";
import { textLeaves, type SearchNode } from "./imap-util.ts";

export async function runSearch(api: BridgeApi, view: FolderView, node: SearchNode): Promise<number[]> {
  const leafHits = new Map<SearchNode, Set<number>>();
  for (const leaf of textLeaves(node)) {
    leafHits.set(leaf, new Set((await api.search(view.info.id, leaf.criteria)).uids));
  }
  const maxUid = view.uids.at(-1) ?? 0;
  const test = (n: SearchNode, uid: number, seq: number): boolean => {
    switch (n.kind) {
      case "all":
        return true;
      case "none":
        return false;
      case "flag":
        return (view.flags.get(uid) ?? []).includes(n.flag) === n.set;
      case "text":
        return leafHits.get(n)?.has(uid) ?? false;
      case "date": {
        const day = (view.dates.get(uid) ?? "").slice(0, 10);
        if (!day) return false;
        return n.op === "since" ? day >= n.day : n.op === "before" ? day < n.day : day === n.day;
      }
      case "uid":
        return parseSequenceSet(n.set, maxUid)(uid);
      case "seq":
        return parseSequenceSet(n.set, view.uids.length)(seq);
      case "not":
        return !test(n.node, uid, seq);
      case "or":
        return test(n.a, uid, seq) || test(n.b, uid, seq);
      case "and":
        return n.nodes.every((child) => test(child, uid, seq));
    }
  };
  return view.uids.filter((uid, index) => test(node, uid, index + 1));
}
