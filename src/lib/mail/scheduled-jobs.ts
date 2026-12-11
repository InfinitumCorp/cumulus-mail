import { purgeDueDeletions } from "./account-deletion.ts";
import type { StripeClient } from "./billing.ts";
import type { OutboundConfig } from "./outbound/config.ts";
import { processOutboundQueue, queueDepth, type QueueReport } from "./outbound/queue.ts";
import { metric } from "../observability/metrics.ts";
import type { MailQuery } from "./query.ts";
import { releaseScheduledMail, type ReleaseReport } from "./release.ts";
import { sweepExpiredMeet } from "../meet/signaling.ts";
import { sweepExpiredLinks } from "./protect-store.ts";

export type ScheduledJobsReport = ReleaseReport & {
  outbound: QueueReport | null;
  deletions: { purged: number; failed: number };
  meet: { peers: number; signals: number };
  links: { shares: number; protected: number };
};

/**
 * One run of the scheduled jobs, given a database and storage:
 *   1. release due scheduled drafts and expired undo holds;
 *   2. send due outbound queue rows, when SMTP is configured;
 *   3. hard-delete mailboxes whose 7-day deletion grace period has ended;
 *   4. drop expired Cumulus Meet roster rows and signals in every room;
 *   5. drop expired attachment share grants and blank expired password-protected messages.
 * Safe to overlap: the queue claims rows atomically, releases skip drafts edited meanwhile, and a purge
 * that runs twice finds nothing the second time.
 *
 * Each job runs even when an earlier one throws (a stuck SMTP queue must not hold up drafts or account
 * deletions). A failure is logged per job and the run then throws ScheduledJobsError, so the caller still
 * sees a failed run.
 */
export async function runScheduledJobsOn(
  db: MailQuery,
  storageFor: Parameters<typeof releaseScheduledMail>[1],
  now: number,
  options: { outbound: OutboundConfig | null; stripe?: StripeClient | null },
): Promise<ScheduledJobsReport> {
  const failures: ScheduledJobFailure[] = [];
  // A function declaration, not a generic arrow: scripts/i18n-extract.mjs parses .ts as TSX, where
  // `<T>(…) =>` reads as a JSX element and its code would land in the UI string catalog.
  async function job<T>(name: string, run: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await run();
    } catch (error) {
      failures.push({ job: name, error });
      console.error(JSON.stringify({ event: "mail.schedule.stage_failed", stage: name, error: jobErrorText(error) }));
      return fallback;
    }
  }
  const released = await job("release", () => releaseScheduledMail(db, storageFor, now), { tenants: 0, released: 0, failed: 0 });
  const outbound = options.outbound;
  // The queue-depth metric after each send run, as the US worker's cron emits it: the "Outbound stuck" alert
  // (docs/ops/alerts.md) reads it on both copies.
  const queue = outbound
    ? await job("outbound", async () => {
        const report = await processOutboundQueue(db, outbound, { now: new Date(now) });
        metric("mail.queue.depth", await queueDepth(db, new Date(now)));
        return report;
      }, null)
    : null;
  const deletions = await job(
    "deletions",
    () => purgeDueDeletions(db, storageFor, new Date(now), { stripe: options.stripe }),
    { purged: 0, failed: 0 },
  );
  const meet = await job("meet", () => sweepExpiredMeet(db, now), { peers: 0, signals: 0 });
  const links = await job("links", () => sweepExpiredLinks(db, now), { shares: 0, protected: 0 });
  const report = { ...released, outbound: queue, deletions, meet, links };
  if (failures.length > 0) throw new ScheduledJobsError(failures, report);
  return report;
}

export type ScheduledJobFailure = { job: string; error: unknown };

/** Some jobs of a run failed; `report` holds what the others did. */
export class ScheduledJobsError extends Error {
  readonly failures: ScheduledJobFailure[];
  readonly report: ScheduledJobsReport;
  constructor(failures: ScheduledJobFailure[], report: ScheduledJobsReport) {
    super(`scheduled jobs failed: ${failures.map((item) => `${item.job}: ${jobErrorText(item.error)}`).join("; ")}`, {
      cause: failures[0]?.error,
    });
    this.name = "ScheduledJobsError";
    this.failures = failures;
    this.report = report;
  }
}

/** An error's message for logs, without a database URL that a driver error may quote. */
function jobErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : "failed";
  if (/postgres(ql)?:\/\//i.test(message)) return "failed";
  return message.slice(0, 300);
}
