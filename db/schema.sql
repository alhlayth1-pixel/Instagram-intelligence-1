-- Instagram Intelligence schema (idempotent). Applied automatically at startup.
create table if not exists schema_migrations (version int primary key, applied_at timestamptz not null default now());

create table if not exists leads (
  id bigserial primary key,
  username_norm text not null,
  username text not null,
  profile_url text not null,
  profile_url_norm text not null,
  full_name text, category text, biography text,
  email text, phone text, whatsapp text, website text, location text,
  followers bigint, following bigint, posts_count bigint,
  is_business boolean, is_verified boolean,
  business_info text, match_reason text, source_keyword text,
  keywords text[] not null default '{}',
  contact_status text not null default 'NOT_SCANNED',
  contact_posts_scanned int not null default 0,
  contact_scanned_at timestamptz,
  status text not null default 'DISCOVERED',
  discovered_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  times_seen int not null default 1,
  delivered_at timestamptz, delivered_export_id uuid, reserved_export_id uuid,
  extra jsonb not null default '{}'::jsonb,
  constraint leads_username_chk check (username_norm = lower(username_norm) and username_norm ~ '^[a-z0-9._]{1,30}$'),
  constraint leads_url_chk check (profile_url_norm = 'https://www.instagram.com/' || username_norm || '/'),
  constraint leads_status_chk check (status in ('DISCOVERED','DELIVERED')),
  constraint leads_contact_chk check (contact_status in ('NOT_SCANNED','FOUND','NOT_FOUND','SCAN_INCOMPLETE')),
  constraint leads_delivered_chk check ((status = 'DELIVERED') = (delivered_at is not null))
);
create unique index if not exists leads_username_uq on leads (username_norm);
create unique index if not exists leads_url_uq on leads (profile_url_norm);
create index if not exists leads_status_idx on leads (status, discovered_at);
create index if not exists leads_contact_idx on leads (contact_status);
create index if not exists leads_keywords_gin on leads using gin (keywords);

-- Search location (chosen together with keywords). Location never affects deduplication (username is the key).
alter table leads add column if not exists source_location text;
alter table leads add column if not exists locations text[] not null default '{}';
alter table leads add column if not exists location_confirmed boolean;
create index if not exists leads_locations_gin on leads using gin (locations);

create table if not exists lead_contacts (
  id bigserial primary key,
  lead_id bigint not null references leads(id) on delete restrict,
  kind text not null check (kind in ('email','phone','whatsapp')),
  value text not null, value_norm text not null,
  source text not null check (source in ('bio','business_email','business_phone','business_contact','post_caption','website','profile_link')),
  source_ref text, found_at timestamptz not null default now(),
  unique (lead_id, kind, value_norm)
);

create table if not exists keywords (
  id bigserial primary key, keyword_norm text not null unique, keyword text not null,
  first_used_at timestamptz not null default now(), last_used_at timestamptz not null default now(), times_used int not null default 1
);

create table if not exists search_runs (
  id uuid primary key default gen_random_uuid(),
  keywords text[] not null,
  status text not null default 'QUEUED' check (status in ('QUEUED','RUNNING','COMPLETED','FAILED','INTERRUPTED','CANCELLED','NEEDS_HUMAN')),
  params jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(), started_at timestamptz, finished_at timestamptz,
  profiles_visited int not null default 0, accounts_found int not null default 0,
  leads_new int not null default 0, leads_seen_before int not null default 0,
  progress jsonb not null default '{}'::jsonb, error text
);
create table if not exists search_run_leads (
  run_id uuid not null references search_runs(id) on delete restrict,
  lead_id bigint not null references leads(id) on delete restrict,
  keyword text not null, matched_reason text, was_new boolean not null, seen_at timestamptz not null default now(),
  primary key (run_id, lead_id)
);

create table if not exists exports (
  id uuid primary key default gen_random_uuid(),
  scope text not null default 'new' check (scope in ('new','history','backup')),
  formats text[] not null,
  status text not null default 'CREATED' check (status in ('CREATED','DELIVERED','EXPIRED','FAILED')),
  filters jsonb not null default '{}'::jsonb,
  lead_count int not null default 0,
  filename_base text not null,
  xlsx_bytes bytea, csv_bytes bytea,
  created_at timestamptz not null default now(), expires_at timestamptz not null,
  delivered_at timestamptz, delivery_method text, error text
);
create table if not exists export_leads (
  export_id uuid not null references exports(id) on delete restrict,
  lead_id bigint not null references leads(id) on delete restrict,
  primary key (export_id, lead_id)
);

create table if not exists browser_sessions (
  name text primary key, storage_state_enc text,
  status text not null default 'NONE' check (status in ('NONE','VALID','EXPIRED','CHALLENGE','BLOCKED')),
  username text, updated_at timestamptz not null default now(), last_ok_at timestamptz, note text
);
create table if not exists app_events (id bigserial primary key, ts timestamptz not null default now(), level text not null, event text not null, detail jsonb);
create index if not exists app_events_ts_idx on app_events (ts desc);

create table if not exists oauth_clients (
  client_id text primary key, client_name text, redirect_uris text[] not null, created_at timestamptz not null default now()
);
create table if not exists oauth_codes (
  code_hash text primary key, client_id text not null, redirect_uri text not null, code_challenge text not null,
  scope text, expires_at timestamptz not null, used_at timestamptz
);
create table if not exists oauth_refresh (
  token_hash text primary key, family text not null, client_id text not null, scope text,
  expires_at timestamptz not null, used_at timestamptz, revoked_at timestamptz, created_at timestamptz not null default now()
);

-- Permanence rules enforced by the database itself.
create or replace function leads_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'leads are permanent history and cannot be deleted'; end if;
  if new.username_norm <> old.username_norm then raise exception 'username_norm is immutable'; end if;
  if old.status = 'DELIVERED' then
    if new.status <> 'DELIVERED' then raise exception 'a DELIVERED lead can never return to DISCOVERED'; end if;
    new.delivered_at := old.delivered_at; new.delivered_export_id := old.delivered_export_id; new.discovered_at := old.discovered_at;
  end if;
  return new;
end $$;
create or replace trigger leads_guard_upd before update on leads for each row execute function leads_guard();
create or replace trigger leads_guard_del before delete on leads for each row execute function leads_guard();
create or replace function leads_no_truncate() returns trigger language plpgsql as $$
begin raise exception 'leads cannot be truncated'; end $$;
create or replace trigger leads_guard_trunc before truncate on leads for each statement execute function leads_no_truncate();

-- Atomic ingest: one row per normalized username, merges new info, never touches delivery state.
create or replace function ingest_lead(p jsonb, p_run uuid, p_keyword text)
returns table(lead_id bigint, is_new boolean, lead_status text) language plpgsql as $$
declare v_id bigint; v_new boolean; v_status text; v_kw text := lower(btrim(coalesce(p_keyword,'')));
begin
  insert into leads (username_norm, username, profile_url, profile_url_norm, full_name, category, biography, website, location,
                     followers, following, posts_count, is_business, is_verified, business_info, match_reason, source_keyword, keywords, extra)
  values (p->>'username_norm', coalesce(p->>'username', p->>'username_norm'), 'https://www.instagram.com/' || (p->>'username_norm') || '/',
          'https://www.instagram.com/' || (p->>'username_norm') || '/', nullif(p->>'full_name',''), nullif(p->>'category',''), nullif(p->>'biography',''),
          nullif(p->>'website',''), nullif(p->>'location',''), (p->>'followers')::bigint, (p->>'following')::bigint, (p->>'posts_count')::bigint,
          (p->>'is_business')::boolean, (p->>'is_verified')::boolean, nullif(p->>'business_info',''), nullif(p->>'match_reason',''),
          nullif(v_kw,''), case when v_kw = '' then '{}'::text[] else array[v_kw] end, coalesce(p->'extra','{}'::jsonb))
  on conflict (username_norm) do update set
    username = excluded.username,
    full_name = coalesce(excluded.full_name, leads.full_name), category = coalesce(excluded.category, leads.category),
    biography = coalesce(excluded.biography, leads.biography), website = coalesce(excluded.website, leads.website),
    location = coalesce(excluded.location, leads.location), followers = coalesce(excluded.followers, leads.followers),
    following = coalesce(excluded.following, leads.following), posts_count = coalesce(excluded.posts_count, leads.posts_count),
    is_business = coalesce(excluded.is_business, leads.is_business), is_verified = coalesce(excluded.is_verified, leads.is_verified),
    business_info = coalesce(excluded.business_info, leads.business_info),
    match_reason = coalesce(leads.match_reason, excluded.match_reason),
    keywords = (select coalesce(array_agg(distinct k), '{}') from unnest(leads.keywords || excluded.keywords) k),
    last_seen_at = now(), times_seen = leads.times_seen + 1
  returning leads.id, (xmax = 0), leads.status into v_id, v_new, v_status;
  if v_kw <> '' then
    insert into keywords (keyword_norm, keyword) values (v_kw, p_keyword)
    on conflict (keyword_norm) do update set times_used = keywords.times_used + 1, last_used_at = now();
  end if;
  if p_run is not null then
    insert into search_run_leads (run_id, lead_id, keyword, matched_reason, was_new)
    values (p_run, v_id, coalesce(p_keyword,''), nullif(p->>'match_reason',''), v_new) on conflict do nothing;
  end if;
  return query select v_id, v_new, v_status;
end $$;

-- Store contacts found by the scan and compute the contact status (never downgrades FOUND).
create or replace function record_contacts(p_lead bigint, p_contacts jsonb, p_complete boolean, p_posts_scanned int)
returns text language plpgsql as $$
declare v_status text; v_count int;
begin
  insert into lead_contacts (lead_id, kind, value, value_norm, source, source_ref)
  select p_lead, c->>'kind', c->>'value', c->>'value_norm', c->>'source', c->>'source_ref'
  from jsonb_array_elements(coalesce(p_contacts,'[]'::jsonb)) c on conflict do nothing;
  select count(*) into v_count from lead_contacts where lead_id = p_lead;
  v_status := case when v_count > 0 then 'FOUND' when p_complete then 'NOT_FOUND' else 'SCAN_INCOMPLETE' end;
  update leads set contact_status = v_status, contact_scanned_at = now(),
    contact_posts_scanned = greatest(contact_posts_scanned, coalesce(p_posts_scanned,0)),
    email = (select value from lead_contacts where lead_id = p_lead and kind='email' order by case source when 'business_email' then 0 when 'bio' then 1 else 2 end, id limit 1),
    phone = (select value from lead_contacts where lead_id = p_lead and kind='phone' order by case source when 'business_phone' then 0 when 'bio' then 1 else 2 end, id limit 1),
    whatsapp = (select value from lead_contacts where lead_id = p_lead and kind='whatsapp' order by id limit 1)
  where id = p_lead;
  return v_status;
end $$;

-- Mark an export delivered; idempotent. Only now do its leads become permanently DELIVERED.
create or replace function deliver_export(p_export uuid, p_method text) returns int language plpgsql as $$
declare v_n int := 0; v_status text;
begin
  select status into v_status from exports where id = p_export for update;
  if v_status is null then raise exception 'unknown export %', p_export; end if;
  if v_status = 'DELIVERED' then return 0; end if;
  if v_status <> 'CREATED' then raise exception 'export % is %, cannot be delivered', p_export, v_status; end if;
  update leads set status = 'DELIVERED', delivered_at = now(), delivered_export_id = p_export, reserved_export_id = null
   where id in (select lead_id from export_leads where export_id = p_export) and status <> 'DELIVERED';
  get diagnostics v_n = row_count;
  update exports set status = 'DELIVERED', delivered_at = now(), delivery_method = p_method where id = p_export;
  return v_n;
end $$;

-- Release reservations of exports that were never delivered (expired or cancelled).
create or replace function release_stale_exports(p_cancel uuid default null) returns int language plpgsql as $$
declare v_n int := 0;
begin
  update exports set status = 'EXPIRED'
   where status = 'CREATED' and scope = 'new' and (expires_at < now() or id = p_cancel);
  update leads set reserved_export_id = null
   where reserved_export_id is not null and status = 'DISCOVERED'
     and not exists (select 1 from exports e where e.id = leads.reserved_export_id and e.status = 'CREATED');
  get diagnostics v_n = row_count;
  return v_n;
end $$;

create or replace function tag_location(p_lead bigint, p_location text, p_confirmed boolean) returns void language plpgsql as $$
declare v_loc text := lower(btrim(coalesce(p_location,'')));
begin
  update leads set
    source_location = coalesce(source_location, nullif(v_loc,'')),
    locations = case when v_loc = '' then locations else (select coalesce(array_agg(distinct k), '{}') from unnest(locations || array[v_loc]) k) end,
    location_confirmed = case when location_confirmed is null then p_confirmed when p_confirmed is null then location_confirmed else location_confirmed or p_confirmed end
  where id = p_lead;
end $$;

insert into schema_migrations (version) values (2) on conflict do nothing;
insert into schema_migrations (version) values (1) on conflict do nothing;

-- v3: the browser can run on the owner's laptop (worker) while the cloud server only coordinates.
alter table search_runs add column if not exists cancel_requested boolean not null default false;
create table if not exists worker_heartbeat (name text primary key, last_seen timestamptz not null default now(), info jsonb not null default '{}'::jsonb);
create table if not exists browser_commands (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('deep_check','search_accounts','browse_profile')),
  args jsonb not null default '{}'::jsonb,
  status text not null default 'QUEUED' check (status in ('QUEUED','RUNNING','DONE','FAILED')),
  result jsonb, error text,
  created_at timestamptz not null default now(), started_at timestamptz, finished_at timestamptz
);
create index if not exists browser_commands_status_idx on browser_commands (status, created_at);
insert into schema_migrations (version) values (3) on conflict do nothing;
