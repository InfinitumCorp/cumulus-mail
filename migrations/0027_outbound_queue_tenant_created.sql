-- Every outside send asks two per-mailbox questions of the queue: how many recipients this mailbox
-- queued in the last 24 hours (sendDecision, limits.ts) and in the last few minutes (the burst check,
-- safety.ts). Both filter on (tenant_id, created_at). The queue keeps every row ever sent and only the
-- primary key (tenant_id, id) covered tenant_id, so each send read the mailbox's whole sending history.
-- Additive; safe to build before or after deploying code.
create index if not exists outbound_queue_tenant_created on cumulus_mail.outbound_queue (tenant_id, created_at);
-- Undo (nothing is lost; the per-send counts read the mailbox's whole queue history again):
--   drop index if exists cumulus_mail.outbound_queue_tenant_created;
--   delete from public._migrations where name = '0027_outbound_queue_tenant_created.sql';
