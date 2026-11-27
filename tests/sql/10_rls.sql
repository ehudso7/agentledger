-- Row level security: members see only their org; members cannot write; nobody
-- reads key hashes or server-only tables through the API roles.
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000000a', 'alice@example.com'),
  ('00000000-0000-0000-0000-00000000000b', 'bob@example.com'),
  ('00000000-0000-0000-0000-00000000000c', 'carol@example.com');

-- Alice creates org A through the RPC (as authenticated), Bob creates org B.
set local role authenticated;
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000a"}';
create temp table t_ids (k text primary key, v uuid) on commit drop;
grant all on t_ids to authenticated, service_role;
insert into t_ids values ('org_a', public.create_organization('Org A'));
insert into public.agents (org_id, name, created_by) select v, 'alpha', auth.uid() from t_ids where k = 'org_a';
insert into public.caps (org_id, period, limit_usd, created_by) select v, 'day', 10, auth.uid() from t_ids where k = 'org_a';
insert into public.agent_api_keys (org_id, agent_id, key_hash, key_prefix, created_by)
  select a.org_id, a.id, repeat('a', 64), 'al_live_aaaa', auth.uid() from public.agents a where a.name = 'alpha';

set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000b"}';
insert into t_ids values ('org_b', public.create_organization('Org B'));

do $$ begin
  -- Bob sees only his own org and none of Alice's agents, caps or keys.
  if (select count(*) from public.organizations) <> 1 then raise exception 'bob sees other orgs'; end if;
  if exists (select 1 from public.agents) then raise exception 'bob sees alice agents'; end if;
  if exists (select 1 from public.caps) then raise exception 'bob sees alice caps'; end if;
  if exists (select 1 from public.agent_api_keys) then raise exception 'bob sees alice keys'; end if;
end $$;

-- Bob cannot write into Alice's org.
do $$ begin
  begin
    insert into public.agents (org_id, name, created_by) select v, 'evil', auth.uid() from t_ids where k = 'org_a';
    raise exception 'bob inserted an agent into org A';
  exception when insufficient_privilege then null;
  end;
end $$;

-- Invite Carol to org A as a member (Alice), then accept as Carol.
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000a"}';
insert into public.invitations (org_id, email, role, token_hash, invited_by)
  select v, 'carol@example.com', 'member', repeat('c', 64), auth.uid() from t_ids where k = 'org_a';
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000b"}';
do $$ begin
  begin
    perform public.accept_invitation(repeat('c', 64));
    raise exception 'bob accepted an invite addressed to carol';
  exception when insufficient_privilege then null;
  end;
end $$;
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000c"}';
select public.accept_invitation(repeat('c', 64));

do $$ begin
  -- Carol (member) reads agents and caps, but not keys or invitations, and cannot write.
  if (select count(*) from public.agents) <> 1 then raise exception 'member cannot see agents'; end if;
  if (select count(*) from public.caps) <> 1 then raise exception 'member cannot see caps'; end if;
  if exists (select 1 from public.agent_api_keys) then raise exception 'member sees keys'; end if;
  if exists (select 1 from public.invitations) then raise exception 'member sees invitations'; end if;
  begin
    insert into public.caps (org_id, period, limit_usd, created_by) select v, 'month', 5, auth.uid() from t_ids where k = 'org_a';
    raise exception 'member created a cap';
  exception when insufficient_privilege then null;
  end;
  update public.caps set limit_usd = 99999;
  if (select limit_usd from public.caps) <> 10 then raise exception 'member changed a cap'; end if;
end $$;

-- Nobody reads the key hash column through the API role.
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000a"}';
do $$ begin
  begin
    perform key_hash from public.agent_api_keys;
    raise exception 'admin read key_hash';
  exception when insufficient_privilege then null;
  end;
  -- Server-only tables and functions are closed to authenticated.
  begin
    perform 1 from public.reservations;
    raise exception 'authenticated read reservations';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.proxy_begin('{}'::jsonb);
    raise exception 'authenticated called proxy_begin';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.apply_stripe_event('{}'::jsonb);
    raise exception 'authenticated called apply_stripe_event';
  exception when insufficient_privilege then null;
  end;
end $$;

-- Admin upserts alert settings; a member of the org cannot read them (the Slack URL is a secret).
insert into public.alert_settings (org_id, alert_emails) select v, array['ops@example.com'] from t_ids where k = 'org_a'
  on conflict (org_id) do update set alert_emails = excluded.alert_emails;
insert into public.alert_settings (org_id, alert_emails) select v, array['ops2@example.com'] from t_ids where k = 'org_a'
  on conflict (org_id) do update set alert_emails = excluded.alert_emails;
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000c"}';
do $$ begin
  if exists (select 1 from public.alert_settings) then raise exception 'member read alert settings'; end if;
end $$;

-- anon sees nothing at all.
set local role anon;
do $$ begin
  begin
    perform 1 from public.organizations;
    raise exception 'anon read organizations';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.model_prices;
    raise exception 'anon read model_prices';
  exception when insufficient_privilege then null;
  end;
end $$;

-- Dashboard summary refuses non-members.
set local role authenticated;
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000b"}';
do $$ begin
  begin
    perform public.dashboard_summary((select v from t_ids where k = 'org_a'), 30);
    raise exception 'non-member read dashboard';
  exception when insufficient_privilege then null;
  end;
end $$;

rollback;
