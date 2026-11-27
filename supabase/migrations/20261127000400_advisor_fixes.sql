-- Fixes from the Supabase database advisors, run on 2026-11-27 against the
-- first deployed project.
--
-- 1. auth_rls_initplan: wrap auth.uid() in a scalar subquery so Postgres
--    evaluates it once per statement instead of once per row. Behaviour is
--    unchanged; only the plan improves.
-- 2. unindexed_foreign_keys: index the composite (org_id, agent_id) and
--    org/cap/user foreign keys that cascade on delete, so archiving or
--    deleting an agent, organization, cap or user does not scan whole tables.
--    The created_by / invited_by / accepted_by / price_id keys only set null
--    on rare deletes and are left unindexed on purpose.
--
-- Advisor findings deliberately not changed:
-- * rls_enabled_no_policy on reservations, alert_outbox, stripe_events and
--   rate_limit_buckets: these are server-only tables; no policy means no
--   API access, which is the intent.
-- * authenticated_security_definer_function_executable on create_organization,
--   accept_invitation, complete_onboarding, queue_test_alert, org_members:
--   each is meant to be called by signed-in users and checks auth.uid() and
--   membership or admin role itself before doing anything.

-- 1. RLS policies -----------------------------------------------------------
alter policy memberships_delete on public.memberships
  using (role <> 'owner' and (app_private.is_admin(org_id) or user_id = (select auth.uid())));

alter policy memberships_update on public.memberships
  using (app_private.has_role(org_id, array['owner']) and user_id <> (select auth.uid()))
  with check (role in ('admin', 'member'));

alter policy invitations_insert on public.invitations
  with check (app_private.is_admin(org_id) and invited_by = (select auth.uid()) and accepted_at is null and revoked_at is null);

alter policy agents_insert on public.agents
  with check (app_private.is_admin(org_id) and created_by = (select auth.uid()));

alter policy agent_api_keys_insert on public.agent_api_keys
  with check (app_private.is_admin(org_id) and created_by = (select auth.uid()) and revoked_at is null);

alter policy caps_insert on public.caps
  with check (app_private.is_admin(org_id) and created_by = (select auth.uid()));

alter policy support_handoffs_select on public.support_handoffs
  using (user_id = (select auth.uid()) or app_private.is_admin(org_id));

alter policy support_handoffs_insert on public.support_handoffs
  with check (user_id = (select auth.uid()) and app_private.is_member(org_id) and status = 'open');

-- 2. Foreign-key indexes ----------------------------------------------------
create index if not exists agent_api_keys_org_agent_idx on public.agent_api_keys (org_id, agent_id);
create index if not exists usage_events_org_agent_idx on public.usage_events (org_id, agent_id);
create index if not exists spend_daily_org_agent_idx on public.spend_daily (org_id, agent_id);
create index if not exists reservations_org_agent_idx on public.reservations (org_id, agent_id);
create index if not exists alert_outbox_org_idx on public.alert_outbox (org_id);
create index if not exists alert_outbox_cap_idx on public.alert_outbox (cap_id);
create index if not exists support_handoffs_user_idx on public.support_handoffs (user_id);
