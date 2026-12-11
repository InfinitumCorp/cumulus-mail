import { getSql } from "@/lib/db";
import { createStorageDriver, openTenantStorage } from "@/lib/storage";
import { currentOutbound } from "./outbound/config.ts";
import type { MailQuery } from "./query.ts";
import { runScheduledJobsOn, ScheduledJobsError, type ScheduledJobsReport } from "./scheduled-jobs.ts";

/**
 * The scheduled jobs, for POST /api/cron/tick (the Russia copy's scheduler). The same jobs the US copy
 * runs from its Cloudflare cron (workers/email handleScheduled); see src/lib/mail/scheduled-jobs.ts.
 * A failing founder-mailbox check is logged and the jobs still run; the run then throws ScheduledJobsError.
 */
export async function runScheduledJobs(now = Date.now()): Promise<ScheduledJobsReport> {
  const sql = await getSql();
  const db: MailQuery = { query: (text, params) => sql.query(text, params ?? []), transaction: sql.transaction?.bind(sql) };
  let founderError: unknown = null;
  try {
    const { ensureFounderMailbox } = await import("./founder.ts");
    await ensureFounderMailbox(db);
  } catch (error) {
    founderError = error ?? new Error("failed");
    console.error(JSON.stringify({ event: "mail.schedule.stage_failed", stage: "founder" }));
  }
  const driver = createStorageDriver();
  const { deletionStripe } = await import("./account-deletion.ts");
  const run = runScheduledJobsOn(db, (tenantId) => openTenantStorage(tenantId, driver), now, {
    outbound: currentOutbound(),
    stripe: await deletionStripe(),
  });
  if (founderError === null) return run;
  let report: ScheduledJobsReport;
  try {
    report = await run;
  } catch (error) {
    if (!(error instanceof ScheduledJobsError)) throw error;
    throw new ScheduledJobsError([{ job: "founder", error: founderError }, ...error.failures], error.report);
  }
  throw new ScheduledJobsError([{ job: "founder", error: founderError }], report);
}
