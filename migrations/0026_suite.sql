-- Cumulus://Suite in Mail: Cumulus Drive files and Cumulus Meet signalling.
--
-- drive_files: one row per file in the mailbox's Drive view. The bytes live in the same sealed
-- blob storage as attachments (src/lib/storage); names and folders are sealed like subjects
-- (field-crypto.ts), so the database cannot read them. Trashed rows keep their bytes until the
-- owner empties the trash or deletes the file for good.
create table if not exists cumulus_mail.drive_files (
  tenant_id text not null references cumulus_mail.mailboxes (tenant_id) on delete cascade,
  id text not null,
  name_enc text not null,
  folder_enc text not null default '',
  size bigint not null default 0,
  content_type text not null default 'application/octet-stream',
  sha256 text not null,
  object_key text not null,
  starred boolean not null default false,
  trashed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id)
);

create index if not exists drive_files_tenant on cumulus_mail.drive_files (tenant_id);

alter table cumulus_mail.drive_files enable row level security;
revoke all on cumulus_mail.drive_files from public;

-- Cumulus Meet: the signalling relay for the full-mesh WebRTC rooms in
-- src/lib/multiplayer/p2p.ts. Short-lived rows only: the roster (who is in which room, seen in
-- the last 30 seconds) and undelivered offer/answer/ice signals (kept at most 5 minutes). Media
-- never touches the server; it flows browser-to-browser. A meeting may span mailboxes, so these
-- tables are keyed by the room code, not by tenant: the server sees codes, display names and
-- times, nothing else. Peers must be signed in to a mailbox to use the endpoint.
create table if not exists cumulus_mail.rtc_peers (
  room text not null,
  peer text not null,
  tenant_id text not null,
  name text not null default '',
  last_seen bigint not null,
  primary key (room, peer)
);

create table if not exists cumulus_mail.rtc_signals (
  id bigserial primary key,
  room text not null,
  sender text not null,
  recipient text not null,
  kind text not null,
  payload text not null,
  created_at timestamptz not null default now()
);

create index if not exists rtc_signals_room_cursor on cumulus_mail.rtc_signals (room, recipient, id);

alter table cumulus_mail.rtc_peers enable row level security;
revoke all on cumulus_mail.rtc_peers from public;
alter table cumulus_mail.rtc_signals enable row level security;
revoke all on cumulus_mail.rtc_signals from public;

do $rls$
declare
  role_name text;
  table_name text;
begin
  foreach role_name in array array['anon', 'authenticated']
  loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      foreach table_name in array array['cumulus_mail.drive_files', 'cumulus_mail.rtc_peers', 'cumulus_mail.rtc_signals']
      loop
        execute format('revoke all on %s from %I', table_name, role_name);
      end loop;
    end if;
  end loop;
end
$rls$;
