/**
 * Throttle for automatic mailbox -> ontology syncs. Keeps at most one sync per mailbox per
 * `minIntervalMs`, so a hook on mailbox reads cannot hammer the store. Pure and clock-injected.
 */
export class SyncThrottle {
  private readonly last = new Map<string, number>();
  private readonly minIntervalMs: number;
  private readonly now: () => number;

  constructor(minIntervalMs = 60_000, now: () => number = Date.now) {
    this.minIntervalMs = minIntervalMs;
    this.now = now;
  }

  /** True (and the slot is claimed) when `mailboxId` is due for a sync. */
  claim(mailboxId: string): boolean {
    const t = this.now();
    const prev = this.last.get(mailboxId);
    if (prev !== undefined && t - prev < this.minIntervalMs) return false;
    this.last.delete(mailboxId); // re-insert so Map order tracks recency
    this.last.set(mailboxId, t);
    if (this.last.size > 10_000) {
      const oldest = this.last.keys().next().value;
      if (oldest !== undefined) this.last.delete(oldest);
    }
    return true;
  }

  /** Release a claim, e.g. when the sync failed and should be retried at once. */
  release(mailboxId: string): void {
    this.last.delete(mailboxId);
  }
}
