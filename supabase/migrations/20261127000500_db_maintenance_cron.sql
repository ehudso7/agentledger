-- Database upkeep runs inside Postgres with pg_cron, every minute, so it does
-- not depend on the Vercel plan (Vercel Hobby only allows daily crons).
-- run_maintenance() releases reservations whose request never settled (so a
-- crashed request cannot hold cap headroom for long) and prunes old
-- rate-limit buckets. Alert delivery needs HTTP, so it stays in the app: it
-- runs inline after any request that may queue an alert, and the Vercel cron
-- (vercel.json) sweeps retries.
--
-- Guarded: plain Postgres without pg_cron (local tests, CI) skips this.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    execute 'create extension if not exists pg_cron with schema pg_catalog';
    -- cron.schedule upserts by job name, so re-running this is safe.
    perform cron.schedule('agentledger-maintenance', '* * * * *', 'select public.run_maintenance()');
  else
    raise notice 'pg_cron not available; schedule public.run_maintenance() another way';
  end if;
end $$;
