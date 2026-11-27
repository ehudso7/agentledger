-- Small RPCs used by the app UI and the in-app concierge.

-- Concierge: 20 messages per user per minute (server only).
create or replace function public.concierge_rate_limit(p_user uuid)
returns boolean language sql security definer set search_path = '' as $$
  select app_private.rate_limit_hit('concierge:' || p_user::text, 20, 60)
$$;
revoke all on function public.concierge_rate_limit(uuid) from public, anon, authenticated;
grant execute on function public.concierge_rate_limit(uuid) to service_role;

-- Queue a test alert for the caller's organization (admins, at most one per minute).
create or replace function public.queue_test_alert(p_org uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_rows integer;
begin
  if not app_private.is_admin(p_org) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  insert into public.alert_outbox (org_id, dedupe_key, kind, payload)
  values (p_org, format('test:%s:%s', p_org, to_char(now() at time zone 'UTC', 'YYYYMMDDHH24MI')), 'test', '{}'::jsonb)
  on conflict (dedupe_key) do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;
revoke all on function public.queue_test_alert(uuid) from public, anon, authenticated;
grant execute on function public.queue_test_alert(uuid) to authenticated;

-- Live cap status for the Caps page: spend, in-flight reservations and limit per cap, current period.
create or replace function public.cap_status(p_org uuid)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  v_day date := app_private.utc_day(now());
  v_month date := app_private.utc_month(now());
begin
  if not app_private.is_member(p_org) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', c.id, 'agent_id', c.agent_id, 'agent_name', a.name, 'period', c.period, 'limit_usd', c.limit_usd, 'enabled', c.enabled,
      'spent_usd', coalesce(sc.spent_usd, 0), 'reserved_usd', coalesce(sc.reserved_usd, 0),
      'resets_at', app_private.period_reset_at(c.period, case when c.period = 'day' then v_day else v_month end)
    ) order by c.agent_id nulls first, c.period)
    from public.caps c
    left join public.agents a on a.id = c.agent_id
    left join public.spend_counters sc
      on sc.org_id = c.org_id and sc.agent_id is not distinct from c.agent_id and sc.period = c.period
     and sc.period_start = case when c.period = 'day' then v_day else v_month end
    where c.org_id = p_org
  ), '[]'::jsonb);
end $$;
revoke all on function public.cap_status(uuid) from public, anon, authenticated;
grant execute on function public.cap_status(uuid) to authenticated;
grant execute on function app_private.period_reset_at(text, date) to authenticated;

-- Team roster with emails (auth.users is not readable through the API). Members only.
create or replace function public.org_members(p_org uuid)
returns table (user_id uuid, email text, role text, joined_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not app_private.is_member(p_org) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
    select m.user_id, u.email::text, m.role, m.created_at
    from public.memberships m join auth.users u on u.id = m.user_id
    where m.org_id = p_org
    order by m.created_at;
end $$;
revoke all on function public.org_members(uuid) from public, anon, authenticated;
grant execute on function public.org_members(uuid) to authenticated;
