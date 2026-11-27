-- AgentLedger core schema: organizations, members, agents, keys, pricing,
-- usage, caps, counters, alerts, billing, rate limits, support handoffs.
--
-- Conventions
-- * Every table has RLS enabled. Tables written only by the server (usage,
--   counters, reservations, outbox, rate limits, Stripe events) have no write
--   policies at all; the service role bypasses RLS and calls the security
--   definer functions in 20261127000100_functions.sql.
-- * Money is numeric USD (exact). Prices are USD per 1M tokens, which is the
--   same number as micro-dollars per token.
-- * Spend periods are UTC calendar days and UTC calendar months.

create schema if not exists app_private;
revoke all on schema app_private from public;
grant usage on schema app_private to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Organizations and members
-- ---------------------------------------------------------------------------
create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 100),
  created_by uuid references auth.users(id) on delete set null,
  stripe_customer_id text unique,
  onboarding_completed_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.memberships (
  org_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'admin', 'member')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index memberships_user_idx on public.memberships (user_id);

create table public.invitations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  email text not null check (email = lower(email) and char_length(email) between 3 and 254 and position('@' in email) > 1),
  role text not null check (role in ('admin', 'member')),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  invited_by uuid references auth.users(id) on delete set null,
  expires_at timestamptz not null default now() + interval '7 days',
  accepted_at timestamptz,
  accepted_by uuid references auth.users(id) on delete set null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index invitations_org_idx on public.invitations (org_id);

-- Membership helpers. security definer so policies can call them without
-- recursing into the memberships policy; search_path pinned to ''.
create or replace function app_private.is_member(p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.memberships m where m.org_id = p_org and m.user_id = auth.uid())
$$;

create or replace function app_private.has_role(p_org uuid, p_roles text[])
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.memberships m
    where m.org_id = p_org and m.user_id = auth.uid() and m.role = any (p_roles)
  )
$$;

create or replace function app_private.is_admin(p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select app_private.has_role(p_org, array['owner', 'admin'])
$$;

revoke all on function app_private.is_member(uuid), app_private.has_role(uuid, text[]), app_private.is_admin(uuid) from public;
grant execute on function app_private.is_member(uuid), app_private.has_role(uuid, text[]), app_private.is_admin(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Agents and per-agent API keys
-- ---------------------------------------------------------------------------
create table public.agents (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  description text check (description is null or char_length(description) <= 500),
  created_by uuid references auth.users(id) on delete set null,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  unique (org_id, id)
);
create unique index agents_org_name_active_idx on public.agents (org_id, lower(name)) where archived_at is null;

-- Keys are stored as SHA-256 hex of the full key. The key itself is shown to
-- the user once and never stored. Keys are 256-bit random, so a fast hash is
-- appropriate (no password stretching needed).
create table public.agent_api_keys (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  agent_id uuid not null,
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  key_prefix text not null check (char_length(key_prefix) between 8 and 24),
  label text check (label is null or char_length(label) <= 80),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  last_used_at timestamptz,
  foreign key (org_id, agent_id) references public.agents (org_id, id) on delete cascade
);
create index agent_api_keys_agent_idx on public.agent_api_keys (agent_id);

-- ---------------------------------------------------------------------------
-- Pricing (editable in the database; history kept via effective windows)
-- ---------------------------------------------------------------------------
create table public.model_prices (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('openai', 'anthropic', 'xai')),
  -- Matches the reported model exactly, or followed by a snapshot suffix
  -- (so 'claude-haiku-4-5' also prices 'claude-haiku-4-5-20251001').
  model_id text not null check (model_id ~ '^[a-z0-9][a-z0-9._-]{0,99}$'),
  -- Tier floor: this row applies when the request's total prompt tokens
  -- (uncached + cache reads + cache writes) are >= this value.
  min_prompt_tokens integer not null default 0 check (min_prompt_tokens >= 0),
  input_usd_per_mtok numeric(14, 6) not null check (input_usd_per_mtok >= 0),
  cached_input_usd_per_mtok numeric(14, 6) check (cached_input_usd_per_mtok >= 0),
  cache_write_usd_per_mtok numeric(14, 6) check (cache_write_usd_per_mtok >= 0),
  cache_write_1h_usd_per_mtok numeric(14, 6) check (cache_write_1h_usd_per_mtok >= 0),
  output_usd_per_mtok numeric(14, 6) not null check (output_usd_per_mtok >= 0),
  effective_from timestamptz not null default now(),
  effective_to timestamptz,
  source_url text not null check (source_url ~ '^https://'),
  verified_on date,
  verified boolean not null default false,
  notes text,
  created_at timestamptz not null default now(),
  check (effective_to is null or effective_to > effective_from),
  unique (provider, model_id, min_prompt_tokens, effective_from)
);
create index model_prices_lookup_idx on public.model_prices (provider, model_id, effective_from desc);

-- ---------------------------------------------------------------------------
-- Usage, rollups, caps and counters
-- ---------------------------------------------------------------------------
create table public.usage_events (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  agent_id uuid not null,
  source text not null check (source in ('proxy', 'otlp')),
  -- proxy:<reservation id> or otlp:<trace id>:<span id>; makes ingestion idempotent.
  dedupe_key text not null check (char_length(dedupe_key) <= 200),
  provider text not null check (char_length(provider) between 1 and 32),
  model text not null check (char_length(model) between 1 and 120),
  input_tokens bigint not null default 0 check (input_tokens >= 0),
  cached_input_tokens bigint not null default 0 check (cached_input_tokens >= 0),
  cache_write_tokens bigint not null default 0 check (cache_write_tokens >= 0),
  cache_write_1h_tokens bigint not null default 0 check (cache_write_1h_tokens >= 0),
  output_tokens bigint not null default 0 check (output_tokens >= 0),
  cost_usd numeric(20, 10) check (cost_usd is null or cost_usd >= 0),
  price_id uuid references public.model_prices(id) on delete set null,
  usage_estimated boolean not null default false,
  status text not null default 'ok' check (status in ('ok', 'error')),
  http_status integer,
  duration_ms integer check (duration_ms is null or duration_ms >= 0),
  trace_id text check (trace_id is null or char_length(trace_id) <= 64),
  span_id text check (span_id is null or char_length(span_id) <= 32),
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (agent_id, dedupe_key),
  foreign key (org_id, agent_id) references public.agents (org_id, id) on delete cascade
);
create index usage_events_org_time_idx on public.usage_events (org_id, occurred_at desc);
create index usage_events_agent_time_idx on public.usage_events (agent_id, occurred_at desc);

create table public.spend_daily (
  org_id uuid not null,
  agent_id uuid not null,
  provider text not null,
  model text not null,
  day date not null,
  cost_usd numeric(20, 10) not null default 0,
  event_count bigint not null default 0,
  unpriced_count bigint not null default 0,
  input_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  primary key (org_id, day, agent_id, provider, model),
  foreign key (org_id, agent_id) references public.agents (org_id, id) on delete cascade
);

create table public.caps (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  agent_id uuid, -- null = org-wide cap
  period text not null check (period in ('day', 'month')),
  limit_usd numeric(14, 2) not null check (limit_usd > 0 and limit_usd <= 10000000),
  enabled boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (org_id, agent_id) references public.agents (org_id, id) on delete cascade
);
create unique index caps_scope_period_idx on public.caps (org_id, agent_id, period) nulls not distinct;

-- One row per (org, scope, period). agent_id null = org-wide counter.
create table public.spend_counters (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.organizations(id) on delete cascade,
  agent_id uuid,
  period text not null check (period in ('day', 'month')),
  period_start date not null,
  spent_usd numeric(20, 10) not null default 0 check (spent_usd >= 0),
  reserved_usd numeric(20, 10) not null default 0 check (reserved_usd >= 0),
  updated_at timestamptz not null default now(),
  foreign key (org_id, agent_id) references public.agents (org_id, id) on delete cascade
);
create unique index spend_counters_scope_idx on public.spend_counters (org_id, agent_id, period, period_start) nulls not distinct;

create table public.reservations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  agent_id uuid not null,
  provider text not null,
  model text not null,
  amount_usd numeric(20, 10) not null check (amount_usd >= 0),
  day date not null,
  month date not null,
  status text not null default 'open' check (status in ('open', 'settled', 'released')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  settled_at timestamptz,
  foreign key (org_id, agent_id) references public.agents (org_id, id) on delete cascade
);
create index reservations_open_idx on public.reservations (expires_at) where status = 'open';

-- ---------------------------------------------------------------------------
-- Alerts
-- ---------------------------------------------------------------------------
create table public.alert_settings (
  org_id uuid primary key references public.organizations(id) on delete cascade,
  slack_webhook_url text check (slack_webhook_url is null or slack_webhook_url ~ '^https://hooks\.slack\.com/services/[A-Za-z0-9/_-]+$'),
  alert_emails text[] not null default '{}' check (cardinality(alert_emails) <= 10),
  updated_at timestamptz not null default now()
);

create table public.alert_outbox (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  cap_id uuid references public.caps(id) on delete cascade,
  -- Dedupe: at most one alert per cap per period.
  dedupe_key text not null unique,
  kind text not null check (kind in ('cap_reached', 'cap_blocked', 'test')),
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed', 'skipped')),
  channels_sent text[] not null default '{}',
  attempts integer not null default 0,
  last_error text,
  next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index alert_outbox_pending_idx on public.alert_outbox (next_attempt_at) where status in ('pending', 'sending');

-- ---------------------------------------------------------------------------
-- Billing
-- ---------------------------------------------------------------------------
create table public.subscriptions (
  org_id uuid primary key references public.organizations(id) on delete cascade,
  stripe_customer_id text,
  stripe_subscription_id text unique,
  status text not null,
  price_id text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  last_event_at timestamptz,
  updated_at timestamptz not null default now()
);

create table public.stripe_events (
  id text primary key,
  type text not null,
  created_at timestamptz not null,
  processed_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Rate limiting (fixed window, shared across serverless instances)
-- ---------------------------------------------------------------------------
create table public.rate_limit_buckets (
  bucket_key text not null,
  window_start timestamptz not null,
  hits integer not null default 0,
  primary key (bucket_key, window_start)
);

-- ---------------------------------------------------------------------------
-- Support: the in-app AI concierge hands off to a person through this table.
-- ---------------------------------------------------------------------------
create table public.support_handoffs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  topic text not null check (topic in ('billing', 'account_security', 'data_request', 'bug', 'other')),
  summary text not null check (char_length(summary) between 1 and 4000),
  status text not null default 'open' check (status in ('open', 'closed')),
  created_at timestamptz not null default now()
);
create index support_handoffs_org_idx on public.support_handoffs (org_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------
alter table public.organizations enable row level security;
alter table public.memberships enable row level security;
alter table public.invitations enable row level security;
alter table public.agents enable row level security;
alter table public.agent_api_keys enable row level security;
alter table public.model_prices enable row level security;
alter table public.usage_events enable row level security;
alter table public.spend_daily enable row level security;
alter table public.caps enable row level security;
alter table public.spend_counters enable row level security;
alter table public.reservations enable row level security;
alter table public.alert_settings enable row level security;
alter table public.alert_outbox enable row level security;
alter table public.subscriptions enable row level security;
alter table public.stripe_events enable row level security;
alter table public.rate_limit_buckets enable row level security;
alter table public.support_handoffs enable row level security;

-- Start from nothing for API roles, then grant exactly what each needs.
revoke all on all tables in schema public from anon, authenticated;

-- organizations: members read; admins rename. Created via create_organization().
grant select on public.organizations to authenticated;
grant update (name) on public.organizations to authenticated;
create policy organizations_select on public.organizations for select to authenticated using (app_private.is_member(id));
create policy organizations_update on public.organizations for update to authenticated
  using (app_private.is_admin(id)) with check (app_private.is_admin(id));

-- memberships: members see their org's roster; admins remove non-owners; anyone may leave (owners via transfer, not here).
grant select, delete on public.memberships to authenticated;
grant update (role) on public.memberships to authenticated;
create policy memberships_select on public.memberships for select to authenticated using (app_private.is_member(org_id));
create policy memberships_delete on public.memberships for delete to authenticated
  using (role <> 'owner' and (app_private.is_admin(org_id) or user_id = auth.uid()));
create policy memberships_update on public.memberships for update to authenticated
  using (app_private.has_role(org_id, array['owner']) and user_id <> auth.uid())
  with check (role in ('admin', 'member'));

-- invitations: admins manage.
grant select, insert on public.invitations to authenticated;
grant update (revoked_at) on public.invitations to authenticated;
create policy invitations_select on public.invitations for select to authenticated using (app_private.is_admin(org_id));
create policy invitations_insert on public.invitations for insert to authenticated
  with check (app_private.is_admin(org_id) and invited_by = auth.uid() and accepted_at is null and revoked_at is null);
create policy invitations_update on public.invitations for update to authenticated
  using (app_private.is_admin(org_id)) with check (app_private.is_admin(org_id));

-- agents: members read; admins create, rename, archive.
grant select on public.agents to authenticated;
grant insert (org_id, name, description, created_by) on public.agents to authenticated;
grant update (name, description, archived_at) on public.agents to authenticated;
create policy agents_select on public.agents for select to authenticated using (app_private.is_member(org_id));
create policy agents_insert on public.agents for insert to authenticated
  with check (app_private.is_admin(org_id) and created_by = auth.uid());
create policy agents_update on public.agents for update to authenticated
  using (app_private.is_admin(org_id)) with check (app_private.is_admin(org_id));

-- agent_api_keys: admins only; the hash column is never readable through the API.
grant select (id, org_id, agent_id, key_prefix, label, created_by, created_at, revoked_at, last_used_at) on public.agent_api_keys to authenticated;
grant insert (org_id, agent_id, key_hash, key_prefix, label, created_by) on public.agent_api_keys to authenticated;
grant update (revoked_at, label) on public.agent_api_keys to authenticated;
create policy agent_api_keys_select on public.agent_api_keys for select to authenticated using (app_private.is_admin(org_id));
create policy agent_api_keys_insert on public.agent_api_keys for insert to authenticated
  with check (app_private.is_admin(org_id) and created_by = auth.uid() and revoked_at is null);
create policy agent_api_keys_update on public.agent_api_keys for update to authenticated
  using (app_private.is_admin(org_id)) with check (app_private.is_admin(org_id));

-- model_prices: readable by signed-in users (shown in the UI). Edited with SQL / set_model_price().
grant select on public.model_prices to authenticated;
create policy model_prices_select on public.model_prices for select to authenticated using (true);

-- usage, rollups, counters, subscriptions: read-only for members.
grant select on public.usage_events, public.spend_daily, public.spend_counters, public.subscriptions to authenticated;
create policy usage_events_select on public.usage_events for select to authenticated using (app_private.is_member(org_id));
create policy spend_daily_select on public.spend_daily for select to authenticated using (app_private.is_member(org_id));
create policy spend_counters_select on public.spend_counters for select to authenticated using (app_private.is_member(org_id));
create policy subscriptions_select on public.subscriptions for select to authenticated using (app_private.is_member(org_id));

-- caps: members read; admins write.
grant select, delete on public.caps to authenticated;
grant insert (org_id, agent_id, period, limit_usd, enabled, created_by) on public.caps to authenticated;
grant update (limit_usd, enabled, updated_at) on public.caps to authenticated;
create policy caps_select on public.caps for select to authenticated using (app_private.is_member(org_id));
create policy caps_insert on public.caps for insert to authenticated
  with check (app_private.is_admin(org_id) and created_by = auth.uid());
create policy caps_update on public.caps for update to authenticated
  using (app_private.is_admin(org_id)) with check (app_private.is_admin(org_id));
create policy caps_delete on public.caps for delete to authenticated using (app_private.is_admin(org_id));

-- alert_settings: admins only (the Slack webhook URL is a secret).
-- Full-row update is granted because upserts send every column; the policy keeps it inside the caller's org.
grant select, insert, update on public.alert_settings to authenticated;
create policy alert_settings_select on public.alert_settings for select to authenticated using (app_private.is_admin(org_id));
create policy alert_settings_insert on public.alert_settings for insert to authenticated with check (app_private.is_admin(org_id));
create policy alert_settings_update on public.alert_settings for update to authenticated
  using (app_private.is_admin(org_id)) with check (app_private.is_admin(org_id));

-- support_handoffs: members file their own; admins see the org's.
grant select, insert on public.support_handoffs to authenticated;
create policy support_handoffs_select on public.support_handoffs for select to authenticated
  using (user_id = auth.uid() or app_private.is_admin(org_id));
create policy support_handoffs_insert on public.support_handoffs for insert to authenticated
  with check (user_id = auth.uid() and app_private.is_member(org_id) and status = 'open');

-- reservations, alert_outbox, stripe_events, rate_limit_buckets: no grants, no policies (server only).

-- Realtime: the dashboard listens for new usage rows (RLS still applies).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    execute 'alter publication supabase_realtime add table public.usage_events';
  end if;
end $$;
