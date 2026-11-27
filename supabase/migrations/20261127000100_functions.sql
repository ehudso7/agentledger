-- AgentLedger server functions.
--
-- Ingestion entry points (proxy_begin, proxy_settle, ingest_otlp) take one
-- jsonb argument and return jsonb so the Supabase RPC client and the plain
-- Postgres test client call them identically. They are executable only by
-- service_role; the Next.js server calls them with the service-role key.
--
-- Hard caps stay correct under concurrency because every request that can
-- spend money takes row locks on the same spend_counters rows (org-day,
-- org-month, agent-day, agent-month) in a fixed order, checks
-- spent + reserved + estimate against every enabled cap, and only then adds
-- its estimate to reserved_usd, all in one transaction. Settlement swaps the
-- reservation for the real cost under the same locks.

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function app_private.utc_day(p_at timestamptz)
returns date language sql immutable set search_path = '' as $$
  select (p_at at time zone 'UTC')::date
$$;

create or replace function app_private.utc_month(p_at timestamptz)
returns date language sql immutable set search_path = '' as $$
  select date_trunc('month', p_at at time zone 'UTC')::date
$$;

-- When a period's cap resets (start of the next UTC day or month).
create or replace function app_private.period_reset_at(p_period text, p_start date)
returns timestamptz language sql immutable set search_path = '' as $$
  select (case when p_period = 'day' then p_start + 1 else (p_start + interval '1 month')::date end)::timestamp at time zone 'UTC'
$$;

create or replace function app_private.find_price(p_provider text, p_model text, p_prompt_tokens bigint, p_at timestamptz)
returns public.model_prices language sql stable security definer set search_path = '' as $$
  select mp.*
  from public.model_prices mp
  where mp.provider = p_provider
    -- Exact id, or the id plus a snapshot suffix (-20251001, -2026-03-05, -latest).
    -- Anything else (e.g. a newer 'claude-opus-5-6' against 'claude-opus-5') is unpriced, so it fails closed.
    and (lower(p_model) = mp.model_id
         or (starts_with(lower(p_model), mp.model_id || '-')
             and substr(lower(p_model), char_length(mp.model_id) + 1) ~ '^-([0-9]{8}|[0-9]{4}-[0-9]{2}-[0-9]{2}|latest)$'))
    and mp.effective_from <= p_at
    and (mp.effective_to is null or mp.effective_to > p_at)
    and mp.min_prompt_tokens <= greatest(p_prompt_tokens, 0)
  order by (lower(p_model) = mp.model_id) desc, char_length(mp.model_id) desc, mp.min_prompt_tokens desc, mp.effective_from desc
  limit 1
$$;

create or replace function app_private.compute_cost(
  p public.model_prices, p_uncached bigint, p_cached bigint, p_cache_write bigint, p_cache_write_1h bigint, p_output bigint
) returns numeric language sql immutable set search_path = '' as $$
  select (
      greatest(p_uncached, 0) * p.input_usd_per_mtok
    + greatest(p_cached, 0) * coalesce(p.cached_input_usd_per_mtok, p.input_usd_per_mtok)
    + greatest(p_cache_write, 0) * coalesce(p.cache_write_usd_per_mtok, p.input_usd_per_mtok)
    + greatest(p_cache_write_1h, 0) * coalesce(p.cache_write_1h_usd_per_mtok, p.cache_write_usd_per_mtok, p.input_usd_per_mtok)
    + greatest(p_output, 0) * p.output_usd_per_mtok
  ) / 1000000
$$;

-- Fixed-window rate limit shared across all app instances. Returns true when allowed.
create or replace function app_private.rate_limit_hit(p_key text, p_limit integer, p_window_seconds integer)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_window timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  v_hits integer;
begin
  insert into public.rate_limit_buckets as b (bucket_key, window_start, hits)
  values (p_key, v_window, 1)
  on conflict (bucket_key, window_start) do update set hits = b.hits + 1
  returning hits into v_hits;
  return v_hits <= p_limit;
end $$;

create or replace function app_private.subscription_active(p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  -- past_due stays usable while Stripe retries the card; canceled/unpaid/incomplete do not.
  select exists (select 1 from public.subscriptions s where s.org_id = p_org and s.status in ('active', 'trialing', 'past_due'))
$$;

-- Creates (if needed) and row-locks the four counters a request touches, in id order.
create or replace function app_private.lock_counters(p_org uuid, p_agent uuid, p_day date, p_month date)
returns setof public.spend_counters language plpgsql security definer set search_path = '' as $$
begin
  insert into public.spend_counters (org_id, agent_id, period, period_start)
  values (p_org, null, 'day', p_day), (p_org, null, 'month', p_month), (p_org, p_agent, 'day', p_day), (p_org, p_agent, 'month', p_month)
  on conflict (org_id, agent_id, period, period_start) do nothing;

  return query
    select c.* from public.spend_counters c
    where c.org_id = p_org
      and (c.agent_id is null or c.agent_id = p_agent)
      and ((c.period = 'day' and c.period_start = p_day) or (c.period = 'month' and c.period_start = p_month))
    order by c.id
    for update;
end $$;

-- Queues one alert per cap, period and limit value.
create or replace function app_private.enqueue_cap_alert(
  p_cap public.caps, p_kind text, p_period_start date, p_spent numeric, p_extra jsonb
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_agent_name text;
  v_rows integer;
begin
  if p_cap.agent_id is not null then
    select a.name into v_agent_name from public.agents a where a.id = p_cap.agent_id;
  end if;
  insert into public.alert_outbox (org_id, cap_id, dedupe_key, kind, payload)
  values (
    p_cap.org_id, p_cap.id,
    format('cap:%s:%s:%s', p_cap.id, p_period_start, p_cap.limit_usd),
    p_kind,
    jsonb_build_object(
      'cap_id', p_cap.id,
      'scope', case when p_cap.agent_id is null then 'org' else 'agent' end,
      'agent_id', p_cap.agent_id,
      'agent_name', v_agent_name,
      'period', p_cap.period,
      'period_start', p_period_start,
      'limit_usd', p_cap.limit_usd,
      'spent_usd', round(p_spent, 6),
      'resets_at', app_private.period_reset_at(p_cap.period, p_period_start)
    ) || coalesce(p_extra, '{}'::jsonb)
  )
  on conflict (dedupe_key) do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;

-- After spend lands, queue an alert for every cap in scope that is now reached.
create or replace function app_private.enqueue_reached_alerts(p_org uuid, p_agent uuid, p_day date, p_month date)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_cap public.caps;
  v_spent numeric;
  v_start date;
  v_count integer := 0;
begin
  for v_cap in
    select c.* from public.caps c
    where c.org_id = p_org and c.enabled and (c.agent_id is null or c.agent_id = p_agent)
  loop
    v_start := case when v_cap.period = 'day' then p_day else p_month end;
    select sc.spent_usd into v_spent from public.spend_counters sc
    where sc.org_id = p_org and sc.agent_id is not distinct from v_cap.agent_id
      and sc.period = v_cap.period and sc.period_start = v_start;
    if coalesce(v_spent, 0) >= v_cap.limit_usd then
      if app_private.enqueue_cap_alert(v_cap, 'cap_reached', v_start, v_spent, null) then
        v_count := v_count + 1;
      end if;
    end if;
  end loop;
  return v_count;
end $$;

create or replace function app_private.add_daily(
  p_org uuid, p_agent uuid, p_provider text, p_model text, p_day date,
  p_cost numeric, p_input bigint, p_output bigint
) returns void language sql security definer set search_path = '' as $$
  insert into public.spend_daily as d (org_id, agent_id, provider, model, day, cost_usd, event_count, unpriced_count, input_tokens, output_tokens)
  values (p_org, p_agent, p_provider, p_model, p_day, coalesce(p_cost, 0), 1, case when p_cost is null then 1 else 0 end, p_input, p_output)
  on conflict (org_id, day, agent_id, provider, model) do update set
    cost_usd = d.cost_usd + excluded.cost_usd,
    event_count = d.event_count + 1,
    unpriced_count = d.unpriced_count + excluded.unpriced_count,
    input_tokens = d.input_tokens + excluded.input_tokens,
    output_tokens = d.output_tokens + excluded.output_tokens
$$;

create or replace function app_private.authenticate_key(p_key_hash text, p_bucket text, p_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_key record;
begin
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_key');
  end if;
  select k.id, k.agent_id, k.org_id, k.last_used_at into v_key
  from public.agent_api_keys k
  join public.agents a on a.id = k.agent_id
  where k.key_hash = p_key_hash and k.revoked_at is null and a.archived_at is null;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_key');
  end if;
  if not app_private.subscription_active(v_key.org_id) then
    return jsonb_build_object('ok', false, 'error', 'subscription_inactive');
  end if;
  if not app_private.rate_limit_hit(p_bucket || ':' || v_key.agent_id, p_limit, 60) then
    return jsonb_build_object('ok', false, 'error', 'rate_limited');
  end if;
  -- Throttled so a busy agent does not write the key row on every request.
  if v_key.last_used_at is null or v_key.last_used_at < now() - interval '1 minute' then
    update public.agent_api_keys set last_used_at = now() where id = v_key.id;
  end if;
  return jsonb_build_object('ok', true, 'agent_id', v_key.agent_id, 'org_id', v_key.org_id);
end $$;

-- ---------------------------------------------------------------------------
-- Proxy: reserve before forwarding
-- p: { key_hash, provider, model, est_prompt_tokens, est_output_tokens, rate_limit_per_minute, reservation_ttl_seconds }
-- ---------------------------------------------------------------------------
create or replace function public.proxy_begin(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_auth jsonb;
  v_org uuid;
  v_agent uuid;
  v_provider text := p ->> 'provider';
  v_model text := p ->> 'model';
  v_est_prompt bigint := greatest(coalesce((p ->> 'est_prompt_tokens')::bigint, 0), 0);
  v_est_output bigint := greatest(coalesce((p ->> 'est_output_tokens')::bigint, 0), 0);
  v_ttl integer := least(greatest(coalesce((p ->> 'reservation_ttl_seconds')::integer, 900), 60), 3600);
  v_price public.model_prices;
  v_estimate numeric;
  v_day date := app_private.utc_day(now());
  v_month date := app_private.utc_month(now());
  v_counter public.spend_counters;
  v_ids bigint[] := '{}';
  v_used jsonb := '{}'::jsonb; -- "<agent|org>:<period>" -> {spent, reserved}
  v_cap public.caps;
  v_key text;
  v_spent numeric;
  v_reserved numeric;
  v_start date;
  v_reservation uuid;
begin
  v_auth := app_private.authenticate_key(p ->> 'key_hash', 'proxy', coalesce((p ->> 'rate_limit_per_minute')::integer, 600));
  if not (v_auth ->> 'ok')::boolean then
    return v_auth;
  end if;
  v_org := (v_auth ->> 'org_id')::uuid;
  v_agent := (v_auth ->> 'agent_id')::uuid;

  if v_provider is null or v_model is null or char_length(v_model) > 120 then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  v_price := app_private.find_price(v_provider, v_model, v_est_prompt, now());
  if v_price.id is null then
    return jsonb_build_object('ok', false, 'error', 'model_not_priced', 'provider', v_provider, 'model', v_model);
  end if;
  v_estimate := app_private.compute_cost(v_price, v_est_prompt, 0, 0, 0, v_est_output);

  for v_counter in select * from app_private.lock_counters(v_org, v_agent, v_day, v_month) loop
    v_ids := v_ids || v_counter.id;
    v_used := v_used || jsonb_build_object(
      (case when v_counter.agent_id is null then 'org' else 'agent' end) || ':' || v_counter.period,
      jsonb_build_object('spent', v_counter.spent_usd, 'reserved', v_counter.reserved_usd)
    );
  end loop;

  -- Check every enabled cap in scope; the tightest one that fails blocks the request.
  for v_cap in
    select c.* from public.caps c
    where c.org_id = v_org and c.enabled and (c.agent_id is null or c.agent_id = v_agent)
    order by c.limit_usd asc
  loop
    v_key := (case when v_cap.agent_id is null then 'org' else 'agent' end) || ':' || v_cap.period;
    v_spent := (v_used -> v_key ->> 'spent')::numeric;
    v_reserved := (v_used -> v_key ->> 'reserved')::numeric;
    if v_spent + v_reserved + v_estimate > v_cap.limit_usd then
      v_start := case when v_cap.period = 'day' then v_day else v_month end;
      perform app_private.enqueue_cap_alert(v_cap, 'cap_blocked', v_start, v_spent, jsonb_build_object('model', v_model));
      return jsonb_build_object(
        'ok', false,
        'error', 'cap_exceeded',
        'cap', jsonb_build_object(
          'cap_id', v_cap.id,
          'scope', case when v_cap.agent_id is null then 'org' else 'agent' end,
          'period', v_cap.period,
          'limit_usd', v_cap.limit_usd,
          'spent_usd', round(v_spent, 6),
          'reserved_usd', round(v_reserved, 6),
          'estimate_usd', round(v_estimate, 6),
          'resets_at', app_private.period_reset_at(v_cap.period, v_start)
        )
      );
    end if;
  end loop;

  update public.spend_counters set reserved_usd = reserved_usd + v_estimate, updated_at = now() where id = any (v_ids);

  insert into public.reservations (org_id, agent_id, provider, model, amount_usd, day, month, expires_at)
  values (v_org, v_agent, v_provider, v_model, v_estimate, v_day, v_month, now() + make_interval(secs => v_ttl))
  returning id into v_reservation;

  return jsonb_build_object('ok', true, 'reservation_id', v_reservation, 'org_id', v_org, 'agent_id', v_agent, 'estimate_usd', v_estimate);
end $$;

-- ---------------------------------------------------------------------------
-- Proxy: settle after the provider answers
-- p: { reservation_id, model, charge: 'actual'|'estimate'|'none', input_tokens, cached_input_tokens,
--      cache_write_tokens, cache_write_1h_tokens, output_tokens, status, http_status, duration_ms }
-- ---------------------------------------------------------------------------
create or replace function public.proxy_settle(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_res public.reservations;
  v_charge text := coalesce(p ->> 'charge', 'actual');
  v_model text := coalesce(nullif(p ->> 'model', ''), null);
  v_input bigint := greatest(coalesce((p ->> 'input_tokens')::bigint, 0), 0);
  v_cached bigint := greatest(coalesce((p ->> 'cached_input_tokens')::bigint, 0), 0);
  v_cw bigint := greatest(coalesce((p ->> 'cache_write_tokens')::bigint, 0), 0);
  v_cw1h bigint := greatest(coalesce((p ->> 'cache_write_1h_tokens')::bigint, 0), 0);
  v_output bigint := greatest(coalesce((p ->> 'output_tokens')::bigint, 0), 0);
  v_price public.model_prices;
  v_cost numeric;
  v_alerts integer;
begin
  if v_charge not in ('actual', 'estimate', 'none') then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  select * into v_res from public.reservations where id = (p ->> 'reservation_id')::uuid for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'unknown_reservation');
  end if;
  if v_res.status = 'settled' then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;
  if v_model is null or char_length(v_model) > 120 then
    v_model := v_res.model;
  end if;

  if v_charge = 'none' then
    v_cost := 0;
  elsif v_charge = 'estimate' then
    v_cost := v_res.amount_usd;
  else
    -- Price the model the provider reported (often a dated id), at the tier the real prompt size lands in.
    v_price := app_private.find_price(v_res.provider, v_model, v_input + v_cached + v_cw + v_cw1h, v_res.created_at);
    if v_price.id is null then
      v_price := app_private.find_price(v_res.provider, v_res.model, v_input + v_cached + v_cw + v_cw1h, v_res.created_at);
    end if;
    if v_price.id is null then
      v_cost := v_res.amount_usd;
      v_charge := 'estimate';
    else
      v_cost := app_private.compute_cost(v_price, v_input, v_cached, v_cw, v_cw1h, v_output);
    end if;
  end if;

  perform 1 from app_private.lock_counters(v_res.org_id, v_res.agent_id, v_res.day, v_res.month);
  update public.spend_counters c set
    reserved_usd = case when v_res.status = 'open' then greatest(c.reserved_usd - v_res.amount_usd, 0) else c.reserved_usd end,
    spent_usd = c.spent_usd + v_cost,
    updated_at = now()
  where c.org_id = v_res.org_id
    and (c.agent_id is null or c.agent_id = v_res.agent_id)
    and ((c.period = 'day' and c.period_start = v_res.day) or (c.period = 'month' and c.period_start = v_res.month));

  update public.reservations set status = 'settled', settled_at = now() where id = v_res.id;

  if v_charge <> 'none' or v_input + v_output > 0 then
    insert into public.usage_events (
      org_id, agent_id, source, dedupe_key, provider, model, input_tokens, cached_input_tokens, cache_write_tokens,
      cache_write_1h_tokens, output_tokens, cost_usd, price_id, usage_estimated, status, http_status, duration_ms, occurred_at
    ) values (
      v_res.org_id, v_res.agent_id, 'proxy', 'proxy:' || v_res.id, v_res.provider, v_model, v_input, v_cached, v_cw,
      v_cw1h, v_output, v_cost, v_price.id, v_charge = 'estimate',
      case when coalesce((p ->> 'status'), 'ok') = 'error' then 'error' else 'ok' end,
      (p ->> 'http_status')::integer, (p ->> 'duration_ms')::integer, v_res.created_at
    ) on conflict (agent_id, dedupe_key) do nothing;
    perform app_private.add_daily(v_res.org_id, v_res.agent_id, v_res.provider, v_model, v_res.day, v_cost, v_input + v_cached + v_cw + v_cw1h, v_output);
  end if;

  v_alerts := app_private.enqueue_reached_alerts(v_res.org_id, v_res.agent_id, v_res.day, v_res.month);
  return jsonb_build_object('ok', true, 'cost_usd', v_cost, 'charged', v_charge, 'alerts_queued', v_alerts);
end $$;

-- ---------------------------------------------------------------------------
-- OTLP ingestion (after the fact: counts toward caps and alerts, cannot block)
-- p: { key_hash, rate_limit_per_minute, spans: [{ trace_id, span_id, provider, model, input_tokens,
--      cached_input_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens, status, duration_ms, occurred_at }] }
-- ---------------------------------------------------------------------------
create or replace function public.ingest_otlp(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_auth jsonb;
  v_org uuid;
  v_agent uuid;
  v_span jsonb;
  v_at timestamptz;
  v_provider text;
  v_model text;
  v_input bigint;
  v_cached bigint;
  v_cw bigint;
  v_cw1h bigint;
  v_output bigint;
  v_price public.model_prices;
  v_cost numeric;
  v_id uuid;
  v_accepted integer := 0;
  v_duplicates integer := 0;
  v_rejected integer := 0;
  v_unpriced integer := 0;
  v_periods jsonb := '{}'::jsonb;
  v_period record;
begin
  v_auth := app_private.authenticate_key(p ->> 'key_hash', 'otlp', coalesce((p ->> 'rate_limit_per_minute')::integer, 120));
  if not (v_auth ->> 'ok')::boolean then
    return v_auth;
  end if;
  v_org := (v_auth ->> 'org_id')::uuid;
  v_agent := (v_auth ->> 'agent_id')::uuid;

  if jsonb_typeof(p -> 'spans') <> 'array' or jsonb_array_length(p -> 'spans') > 1000 then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  -- Oldest first keeps lock order stable across concurrent batches.
  for v_span in
    select s from jsonb_array_elements(p -> 'spans') s order by (s ->> 'occurred_at') asc
  loop
    begin
      v_at := (v_span ->> 'occurred_at')::timestamptz;
    exception when others then
      v_rejected := v_rejected + 1;
      continue;
    end;
    v_provider := lower(coalesce(v_span ->> 'provider', ''));
    v_model := coalesce(v_span ->> 'model', '');
    if v_at is null or v_at < now() - interval '35 days' or v_at > now() + interval '1 hour'
       or char_length(v_provider) not between 1 and 32 or char_length(v_model) not between 1 and 120
       or coalesce(v_span ->> 'trace_id', '') !~ '^[0-9a-f]{32}$' or coalesce(v_span ->> 'span_id', '') !~ '^[0-9a-f]{16}$' then
      v_rejected := v_rejected + 1;
      continue;
    end if;

    v_input := greatest(coalesce((v_span ->> 'input_tokens')::bigint, 0), 0);
    v_cached := greatest(coalesce((v_span ->> 'cached_input_tokens')::bigint, 0), 0);
    v_cw := greatest(coalesce((v_span ->> 'cache_write_tokens')::bigint, 0), 0);
    v_cw1h := greatest(coalesce((v_span ->> 'cache_write_1h_tokens')::bigint, 0), 0);
    v_output := greatest(coalesce((v_span ->> 'output_tokens')::bigint, 0), 0);

    v_price := app_private.find_price(v_provider, v_model, v_input + v_cached + v_cw + v_cw1h, v_at);
    v_cost := case when v_price.id is null then null else app_private.compute_cost(v_price, v_input, v_cached, v_cw, v_cw1h, v_output) end;

    v_id := null;
    insert into public.usage_events (
      org_id, agent_id, source, dedupe_key, provider, model, input_tokens, cached_input_tokens, cache_write_tokens,
      cache_write_1h_tokens, output_tokens, cost_usd, price_id, status, duration_ms, trace_id, span_id, occurred_at
    ) values (
      v_org, v_agent, 'otlp', 'otlp:' || (v_span ->> 'trace_id') || ':' || (v_span ->> 'span_id'), v_provider, v_model,
      v_input, v_cached, v_cw, v_cw1h, v_output, v_cost, v_price.id,
      case when v_span ->> 'status' = 'error' then 'error' else 'ok' end,
      least(greatest(coalesce((v_span ->> 'duration_ms')::bigint, 0), 0), 2147483647)::integer,
      v_span ->> 'trace_id', v_span ->> 'span_id', v_at
    ) on conflict (agent_id, dedupe_key) do nothing
    returning id into v_id;

    if v_id is null then
      v_duplicates := v_duplicates + 1;
      continue;
    end if;
    v_accepted := v_accepted + 1;

    if v_cost is null then
      v_unpriced := v_unpriced + 1;
    else
      perform 1 from app_private.lock_counters(v_org, v_agent, app_private.utc_day(v_at), app_private.utc_month(v_at));
      update public.spend_counters c set spent_usd = c.spent_usd + v_cost, updated_at = now()
      where c.org_id = v_org and (c.agent_id is null or c.agent_id = v_agent)
        and ((c.period = 'day' and c.period_start = app_private.utc_day(v_at)) or (c.period = 'month' and c.period_start = app_private.utc_month(v_at)));
      v_periods := v_periods || jsonb_build_object(app_private.utc_day(v_at)::text, app_private.utc_month(v_at)::text);
    end if;
    perform app_private.add_daily(v_org, v_agent, v_provider, v_model, app_private.utc_day(v_at), v_cost, v_input + v_cached + v_cw + v_cw1h, v_output);
  end loop;

  for v_period in select key::date as day, value #>> '{}' as month from jsonb_each(v_periods) loop
    perform app_private.enqueue_reached_alerts(v_org, v_agent, v_period.day, v_period.month::date);
  end loop;

  return jsonb_build_object('ok', true, 'accepted', v_accepted, 'duplicates', v_duplicates, 'rejected', v_rejected, 'unpriced', v_unpriced);
end $$;

-- ---------------------------------------------------------------------------
-- Maintenance (cron): release reservations whose request never settled, prune buckets.
-- ---------------------------------------------------------------------------
create or replace function public.run_maintenance(p jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_res public.reservations;
  v_released integer := 0;
  v_pruned integer;
begin
  for v_res in
    select * from public.reservations where status = 'open' and expires_at < now()
    order by created_at limit coalesce((p ->> 'limit')::integer, 500)
    for update skip locked
  loop
    perform 1 from app_private.lock_counters(v_res.org_id, v_res.agent_id, v_res.day, v_res.month);
    update public.spend_counters c set reserved_usd = greatest(c.reserved_usd - v_res.amount_usd, 0), updated_at = now()
    where c.org_id = v_res.org_id and (c.agent_id is null or c.agent_id = v_res.agent_id)
      and ((c.period = 'day' and c.period_start = v_res.day) or (c.period = 'month' and c.period_start = v_res.month));
    update public.reservations set status = 'released' where id = v_res.id;
    v_released := v_released + 1;
  end loop;

  delete from public.rate_limit_buckets where window_start < now() - interval '1 hour';
  get diagnostics v_pruned = row_count;
  delete from public.reservations where status <> 'open' and created_at < now() - interval '7 days';

  return jsonb_build_object('ok', true, 'released_reservations', v_released, 'pruned_buckets', v_pruned);
end $$;

-- ---------------------------------------------------------------------------
-- Alert outbox
-- ---------------------------------------------------------------------------
create or replace function public.claim_alerts(p jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_out jsonb;
begin
  with picked as (
    select o.id from public.alert_outbox o
    where o.status in ('pending', 'sending') and o.next_attempt_at <= now()
    order by o.next_attempt_at
    limit least(coalesce((p ->> 'limit')::integer, 25), 100)
    for update skip locked
  ), claimed as (
    update public.alert_outbox o set
      status = 'sending',
      attempts = o.attempts + 1,
      -- Lease: if this worker dies, the row becomes claimable again in 2 minutes.
      next_attempt_at = now() + interval '2 minutes'
    from picked where o.id = picked.id
    returning o.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'org_id', c.org_id, 'kind', c.kind, 'payload', c.payload, 'attempts', c.attempts,
    'channels_sent', to_jsonb(c.channels_sent),
    'org_name', org.name,
    'slack_webhook_url', s.slack_webhook_url,
    'alert_emails', to_jsonb(coalesce(s.alert_emails, '{}'))
  )), '[]'::jsonb) into v_out
  from claimed c
  join public.organizations org on org.id = c.org_id
  left join public.alert_settings s on s.org_id = c.org_id;
  return v_out;
end $$;

-- p: { id, channels_sent: text[], done: bool, error: text|null }
create or replace function public.complete_alert(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_attempts integer;
  v_channels text[] := array(select jsonb_array_elements_text(coalesce(p -> 'channels_sent', '[]'::jsonb)));
begin
  select attempts into v_attempts from public.alert_outbox where id = (p ->> 'id')::uuid for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'unknown_alert');
  end if;
  if coalesce((p ->> 'done')::boolean, false) then
    update public.alert_outbox set
      status = case when cardinality(v_channels) = 0 then 'skipped' else 'sent' end,
      channels_sent = v_channels, sent_at = now(), last_error = p ->> 'error'
    where id = (p ->> 'id')::uuid;
  else
    update public.alert_outbox set
      status = case when v_attempts >= 8 then 'failed' else 'pending' end,
      channels_sent = v_channels,
      last_error = left(p ->> 'error', 1000),
      next_attempt_at = now() + make_interval(mins => least(power(2, v_attempts)::integer, 240))
    where id = (p ->> 'id')::uuid;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------
-- Billing (Stripe webhooks). Idempotent per event id; ignores out-of-order events.
-- p: { event_id, event_type, event_created, org_id, customer_id, subscription_id, status, price_id,
--      current_period_end, cancel_at_period_end }
-- ---------------------------------------------------------------------------
create or replace function public.apply_stripe_event(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid;
  v_created timestamptz := to_timestamp((p ->> 'event_created')::bigint);
  v_rows integer;
begin
  insert into public.stripe_events (id, type, created_at) values (p ->> 'event_id', p ->> 'event_type', v_created)
  on conflict (id) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;

  if p ->> 'subscription_id' is null then
    return jsonb_build_object('ok', true, 'ignored', 'no_subscription');
  end if;

  v_org := nullif(p ->> 'org_id', '')::uuid;
  if v_org is not null and not exists (select 1 from public.organizations where id = v_org) then
    v_org := null;
  end if;
  if v_org is null then
    select id into v_org from public.organizations where stripe_customer_id = p ->> 'customer_id';
  end if;
  if v_org is null then
    select org_id into v_org from public.subscriptions where stripe_subscription_id = p ->> 'subscription_id';
  end if;
  if v_org is null then
    return jsonb_build_object('ok', true, 'ignored', 'unknown_org');
  end if;

  update public.organizations set stripe_customer_id = p ->> 'customer_id'
  where id = v_org and stripe_customer_id is null and p ->> 'customer_id' is not null;

  insert into public.subscriptions as s (
    org_id, stripe_customer_id, stripe_subscription_id, status, price_id, current_period_end, cancel_at_period_end, last_event_at, updated_at
  ) values (
    v_org, p ->> 'customer_id', p ->> 'subscription_id', p ->> 'status', p ->> 'price_id',
    to_timestamp(nullif(p ->> 'current_period_end', '')::bigint), coalesce((p ->> 'cancel_at_period_end')::boolean, false), v_created, now()
  )
  on conflict (org_id) do update set
    stripe_customer_id = excluded.stripe_customer_id,
    stripe_subscription_id = excluded.stripe_subscription_id,
    status = excluded.status,
    price_id = excluded.price_id,
    current_period_end = excluded.current_period_end,
    cancel_at_period_end = excluded.cancel_at_period_end,
    last_event_at = excluded.last_event_at,
    updated_at = now()
  where s.last_event_at is null or excluded.last_event_at >= s.last_event_at;

  return jsonb_build_object('ok', true, 'org_id', v_org);
end $$;

-- ---------------------------------------------------------------------------
-- Pricing edits: closes the current row and opens a new one, so past costs never change.
-- p: { provider, model_id, min_prompt_tokens, input, cached_input, cache_write, cache_write_1h, output, source_url, verified, notes }
-- ---------------------------------------------------------------------------
create or replace function public.set_model_price(p jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_now timestamptz := now();
begin
  update public.model_prices set effective_to = v_now
  where provider = p ->> 'provider' and model_id = p ->> 'model_id'
    and min_prompt_tokens = coalesce((p ->> 'min_prompt_tokens')::integer, 0)
    and effective_to is null;
  insert into public.model_prices (
    provider, model_id, min_prompt_tokens, input_usd_per_mtok, cached_input_usd_per_mtok, cache_write_usd_per_mtok,
    cache_write_1h_usd_per_mtok, output_usd_per_mtok, effective_from, source_url, verified_on, verified, notes
  ) values (
    p ->> 'provider', p ->> 'model_id', coalesce((p ->> 'min_prompt_tokens')::integer, 0), (p ->> 'input')::numeric,
    (p ->> 'cached_input')::numeric, (p ->> 'cache_write')::numeric, (p ->> 'cache_write_1h')::numeric, (p ->> 'output')::numeric,
    v_now, p ->> 'source_url', current_date, coalesce((p ->> 'verified')::boolean, false), p ->> 'notes'
  ) returning id into v_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------------------
-- User-facing RPCs (authenticated)
-- ---------------------------------------------------------------------------
create or replace function public.create_organization(p_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_org uuid;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if p_name is null or char_length(btrim(p_name)) not between 1 and 100 then
    raise exception 'organization name must be 1 to 100 characters' using errcode = '22023';
  end if;
  if (select count(*) from public.memberships where user_id = v_uid and role = 'owner') >= 10 then
    raise exception 'organization limit reached' using errcode = '53400';
  end if;
  insert into public.organizations (name, created_by) values (btrim(p_name), v_uid) returning id into v_org;
  insert into public.memberships (org_id, user_id, role) values (v_org, v_uid, 'owner');
  return v_org;
end $$;

create or replace function public.accept_invitation(p_token_hash text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_inv public.invitations;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  select lower(email) into v_email from auth.users where id = v_uid;
  select * into v_inv from public.invitations
  where token_hash = p_token_hash and accepted_at is null and revoked_at is null and expires_at > now()
  for update;
  if not found then
    raise exception 'invitation is invalid or has expired' using errcode = 'P0002';
  end if;
  if v_inv.email <> v_email then
    raise exception 'invitation was sent to a different email address' using errcode = '42501';
  end if;
  insert into public.memberships (org_id, user_id, role) values (v_inv.org_id, v_uid, v_inv.role)
  on conflict (org_id, user_id) do nothing;
  update public.invitations set accepted_at = now(), accepted_by = v_uid where id = v_inv.id;
  return v_inv.org_id;
end $$;

create or replace function public.complete_onboarding(p_org uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not app_private.is_admin(p_org) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update public.organizations set onboarding_completed_at = coalesce(onboarding_completed_at, now()) where id = p_org;
end $$;

-- Dashboard aggregates. security invoker: RLS decides what the caller can see.
create or replace function public.dashboard_summary(p_org uuid, p_days integer default 30)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  v_today date := app_private.utc_day(now());
  v_month date := app_private.utc_month(now());
  v_days integer := least(greatest(coalesce(p_days, 30), 7), 90);
  v_result jsonb;
begin
  if not app_private.is_member(p_org) then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'today_usd', coalesce((select sum(cost_usd) from public.spend_daily where org_id = p_org and day = v_today), 0),
    'month_usd', coalesce((select sum(cost_usd) from public.spend_daily where org_id = p_org and day >= v_month), 0),
    'month_events', coalesce((select sum(event_count) from public.spend_daily where org_id = p_org and day >= v_month), 0),
    'month_unpriced', coalesce((select sum(unpriced_count) from public.spend_daily where org_id = p_org and day >= v_month), 0),
    'by_agent', coalesce((
      select jsonb_agg(x order by x.cost_usd desc) from (
        select d.agent_id, a.name, sum(d.cost_usd) as cost_usd, sum(d.event_count) as events,
               sum(d.cost_usd) filter (where d.day = v_today) as today_usd
        from public.spend_daily d join public.agents a on a.id = d.agent_id
        where d.org_id = p_org and d.day >= v_month
        group by d.agent_id, a.name
      ) x), '[]'::jsonb),
    'by_model', coalesce((
      select jsonb_agg(x order by x.cost_usd desc) from (
        select d.provider, d.model, sum(d.cost_usd) as cost_usd, sum(d.event_count) as events,
               sum(d.input_tokens) as input_tokens, sum(d.output_tokens) as output_tokens
        from public.spend_daily d
        where d.org_id = p_org and d.day >= v_month
        group by d.provider, d.model
      ) x), '[]'::jsonb),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', g.day, 'cost_usd', coalesce(s.cost_usd, 0)) order by g.day)
      from generate_series(v_today - (v_days - 1), v_today, interval '1 day') as g(day)
      left join (
        select day, sum(cost_usd) as cost_usd from public.spend_daily
        where org_id = p_org and day > v_today - v_days group by day
      ) s on s.day = g.day::date), '[]'::jsonb)
  ) into v_result;
  return v_result;
end $$;

-- ---------------------------------------------------------------------------
-- Grants: ingestion and billing functions are server-only.
-- ---------------------------------------------------------------------------
revoke all on function
  public.proxy_begin(jsonb), public.proxy_settle(jsonb), public.ingest_otlp(jsonb), public.run_maintenance(jsonb),
  public.claim_alerts(jsonb), public.complete_alert(jsonb), public.apply_stripe_event(jsonb), public.set_model_price(jsonb),
  public.create_organization(text), public.accept_invitation(text), public.complete_onboarding(uuid), public.dashboard_summary(uuid, integer)
from public, anon, authenticated;

grant execute on function
  public.proxy_begin(jsonb), public.proxy_settle(jsonb), public.ingest_otlp(jsonb), public.run_maintenance(jsonb),
  public.claim_alerts(jsonb), public.complete_alert(jsonb), public.apply_stripe_event(jsonb), public.set_model_price(jsonb)
to service_role;

grant execute on function
  public.create_organization(text), public.accept_invitation(text), public.complete_onboarding(uuid), public.dashboard_summary(uuid, integer)
to authenticated;

revoke all on all functions in schema app_private from public, anon;
grant execute on all functions in schema app_private to service_role;
grant execute on function app_private.is_member(uuid), app_private.has_role(uuid, text[]), app_private.is_admin(uuid),
  app_private.utc_day(timestamptz), app_private.utc_month(timestamptz) to authenticated;
