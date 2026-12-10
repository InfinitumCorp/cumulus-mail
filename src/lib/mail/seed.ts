import { defaultSettings } from "./settings.ts";
import { limitsFor, newMailboxPlan, planLabel } from "./plans.ts";
import { assertTenantId } from "../storage/adapter.ts";
import { assertFounderAddressAvailable } from "./founder.ts";
import { mailboxAddress } from "./domain.ts";
import { addressBlind, keepOwnAddress, publishAddress } from "./directory.ts";
import { sealText } from "./field-crypto.ts";
import { validEmail } from "./logic.ts";
import { EVENTS, SEED_CONTACTS, SEED_MESSAGES, SEED_TASKS } from "./model.ts";
import type { MailQuery } from "./query.ts";
import { insertMessage, readSettings } from "./records.ts";

/**
 * The demo mailbox (seeded mail, a demo directory with security@, press@ and others): only the local development
 * user, sign-in off (DEV_USER_ID in src/lib/auth/verify.server.ts). (Not isWorkspacePreview(): that is true
 * whenever GROK_PROJECT_ID is unset, production included.) A real person whose username is alex gets an
 * ordinary mailbox, and no demo routes that would shadow other people's addresses.
 */
function isDemo(tenantId: string, email: string): boolean {
  return email === previewAddress() && tenantId === "dev-user";
}

function previewAddress(): string {
  return mailboxAddress("alex");
}

const DEMO_ACCOUNTS: Array<[string, string, string]> = [
  ["demo-mira", "Mira Chen", "mira.chen"],
  ["demo-jordan", "Jordan Hale", "jordan.hale"],
  ["demo-leah", "Leah Okonkwo", "leah"],
  ["demo-security", "CID Security", "security"],
  ["demo-scalvs", "SCALVS", "scalvs"],
  ["demo-ledger", "Firmament Network", "ledger"],
  ["demo-exchange", "Data Exchange", "exchange"],
  ["demo-veil", "VEIL", "veil"],
  ["demo-office", "FIRM Office", "office"],
];

export async function ensureDemoDirectory(db: MailQuery): Promise<void> {
  for (const [tenantId, name, localPart] of DEMO_ACCOUNTS) {
    const address = mailboxAddress(localPart);
    await db.query(
      `insert into cumulus_mail.mailboxes (
         tenant_id, address, address_bidx, display_name, cid, plan, quota_gb, signature, seeded
       ) values ($1,$2,$3,$4,$5,'Free',15,$6,true)
       on conflict (tenant_id) do nothing`,
      [
        tenantId,
        sealText(tenantId, address),
        addressBlind(tenantId, address),
        sealText(tenantId, name),
        `cid:${tenantId}`,
        sealText(tenantId, `${name}\n${address}`),
      ],
    );
    await publishAddress(db, tenantId, address);
  }
}

export async function seedPreviewContents(db: MailQuery, tenantId: string): Promise<void> {
  for (const message of SEED_MESSAGES) {
    await insertMessage(db, tenantId, message, null);
    if (message.folder === "sent") {
      await db.query(
        `insert into cumulus_mail.deliveries (sender_tenant, message_id) values ($1, $2) on conflict do nothing`,
        [tenantId, message.id],
      );
    }
  }
  for (const contact of SEED_CONTACTS) {
    await db.query(
      `insert into cumulus_mail.contacts (tenant_id, id, name, email, org, note) values ($1,$2,$3,$4,$5,$6)
       on conflict do nothing`,
      [tenantId, contact.id, contact.name, contact.email, contact.org, contact.note],
    );
  }
  for (const task of SEED_TASKS) {
    await db.query(
      `insert into cumulus_mail.tasks (tenant_id, id, title, detail, done, message_id) values ($1,$2,$3,$4,$5,$6)
       on conflict do nothing`,
      [tenantId, task.id, task.title, task.detail, task.done, task.messageId ?? null],
    );
  }
  await db.query(
    `insert into cumulus_mail.aliases (tenant_id, address, address_bidx) values ($1, $2, $3)
     on conflict (tenant_id, address_bidx) do nothing`,
    [tenantId, sealText(tenantId, "press@cumuluscloud.app"), addressBlind(tenantId, "press@cumuluscloud.app")],
  );
  await publishAddress(db, tenantId, "press@cumuluscloud.app");
  await db.query(`update cumulus_mail.mailboxes set signature = $2 where tenant_id = $1`, [
    tenantId,
    sealText(tenantId, "Alex Reid\nalex@cumuluscloud.app"),
  ]);
  // The sample calendar belongs to the preview mailbox like the sample mail does. (It used to be added
  // by the client to every mailbox's calendar, so real users saw demo meetings.)
  await db.query(`update cumulus_mail.mailboxes set settings_enc = $2 where tenant_id = $1 and settings_enc is null`, [
    tenantId,
    sealText(tenantId, JSON.stringify({ ...defaultSettings(), events: EVENTS })),
  ]);
}

export async function provisionMailbox(
  db: MailQuery,
  tenantId: string,
  profile: { name: string; email: string; cid: string; plan: string; quotaGb: number },
): Promise<void> {
  assertTenantId(tenantId);
  const email = profile.email.trim().toLowerCase();
  if (!validEmail(email)) throw new Error("Mailbox address is invalid");
  assertFounderAddressAvailable(tenantId, email);
  const startPlan = newMailboxPlan();
  await db.query(
    `insert into cumulus_mail.mailboxes (
       tenant_id, address, address_bidx, display_name, cid, plan, quota_gb, signature, seeded, plan_id
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,false,$9)
     on conflict (tenant_id) do nothing`,
    [
      tenantId,
      sealText(tenantId, email),
      addressBlind(tenantId, email),
      sealText(tenantId, profile.name.slice(0, 200)),
      profile.cid.slice(0, 200),
      planLabel(startPlan),
      limitsFor(startPlan).quotaGb,
      sealText(tenantId, `${profile.name}\n${email}`),
      startPlan,
    ],
  );
  // A mailbox whose Cumulus://ID was deleted (settings.closedAt) isn't routed again by being opened; an open one
  // takes its own address back from any other mailbox's route for it (claimOwnAddress, at most every 10 minutes per mailbox: keepOwnAddress).
  if (!(await readSettings(db, tenantId)).closedAt) await keepOwnAddress(db, tenantId, email);
  if (isDemo(tenantId, email)) await ensureDemoDirectory(db);
  const claimed = await db.query<{ tenant_id: string }>(
    `update cumulus_mail.mailboxes set seeded = true where tenant_id = $1 and seeded = false returning tenant_id`,
    [tenantId],
  );
  if (claimed.length === 0) return;
  if (isDemo(tenantId, email)) {
    await seedPreviewContents(db, tenantId);
    return;
  }
  // A real new mailbox: show "Finish setting up" (display name, signature, contacts) once.
  await db.query(`update cumulus_mail.mailboxes set settings_enc = $2 where tenant_id = $1 and settings_enc is null`, [
    tenantId,
    sealText(tenantId, JSON.stringify({ ...defaultSettings(), setupPending: true })),
  ]);
}
