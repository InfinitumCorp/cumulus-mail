/**
 * Per-mailbox limits on the expensive or abusable session actions (src/lib/mail/mailbox.server.ts).
 * In memory, one window per instance: enough to stop a loop or a script hammering one copy. Sign-in
 * is limited by Better Auth (src/lib/auth/server.ts); sending by the outbound limits
 * (src/lib/mail/outbound/limits.ts).
 */
export class RateLimitedError extends Error {
  readonly retryAfterSeconds: number;
  constructor(action: string, retryAfterSeconds: number) {
    super(`Too many ${action} requests. Try again in ${retryAfterSeconds} s.`);
    this.name = "RateLimitedError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Per mailbox: [requests, window in seconds]. */
export const ACTION_LIMITS = {
  export: [10, 3600],
  import: [10, 3600],
  share: [60, 3600],
  domainCheck: [30, 3600],
  abuseReport: [20, 3600],
  unsubscribe: [60, 3600],
  /** SCALVS briefs and drafts: each one is a model call the operator pays for. Keyed by user. */
  brief: [60, 3600],
  /** @scalvs, @search and @conjure in a draft: an agent run, a paid search API, a forecast. Keyed by user. */
  scalvs: [60, 3600],
  search: [60, 3600],
  conjure: [20, 3600],
  spamReport: [200, 3600],
  /** Stripe Checkout and Billing Portal sessions: each is a Stripe API call on the platform's shared rate limit. */
  billing: [30, 3600],
  deletion: [20, 3600],
  /** Authenticator and security-key attempts, and WKD lookups. */
  factor: [30, 600],
  pgpLookup: [60, 3600],
  /** Small saves sent by a closing tab (src/routes/api/mailbox/delta.ts): at most one per tab close. */
  delta: [120, 3600],
  /** Cumulus Meet signalling (src/routes/api/rtc.ts): roster polls and WebRTC signals while in a meeting. */
  meetPoll: [600, 60],
  meetSignal: [1200, 60],
  /** Cumulus Drive uploads (up to 25 MB each): stops a script churning upload/delete against the blob store. */
  driveUpload: [300, 3600],
} as const satisfies Record<string, readonly [number, number]>;

export type LimitedAction = keyof typeof ACTION_LIMITS;

const windows = new Map<string, { until: number; used: number }>();
// Expired windows are swept when the map is large, at most once a minute: with more than 50,000 live
// windows a sweep per new window would cost a full scan on every request.
let lastSweep = -Infinity;

/** Count one request; throws RateLimitedError when the mailbox is over the action's limit. */
export function takeAction(tenantId: string, action: LimitedAction, now = Date.now()): void {
  const [limit, seconds] = ACTION_LIMITS[action];
  const key = `${action}\0${tenantId}`;
  const window = windows.get(key);
  if (!window || window.until <= now) {
    windows.set(key, { until: now + seconds * 1000, used: 1 });
    if (windows.size > 50_000 && now - lastSweep >= 60_000) {
      lastSweep = now;
      for (const [k, w] of windows) if (w.until <= now) windows.delete(k);
    }
    return;
  }
  if (window.used >= limit) throw new RateLimitedError(action, Math.max(1, Math.ceil((window.until - now) / 1000)));
  window.used += 1;
}

/**
 * takeAction for handlers that answer `{ error }` instead of throwing: the refusal's message when the
 * key is over the action's limit, otherwise null (and the request is counted).
 */
export function actionRefusal(key: string, action: LimitedAction, now = Date.now()): string | null {
  try {
    takeAction(key, action, now);
    return null;
  } catch (error) {
    if (error instanceof RateLimitedError) return error.message;
    throw error;
  }
}

/** For tests. */
export function resetActionLimits(): void {
  windows.clear();
  lastSweep = -Infinity;
}
