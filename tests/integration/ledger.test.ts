/**
 * Runs against the throwaway Postgres started by scripts/test-db.sh, with the
 * real migrations applied. Exercises the ledger SQL through the same store
 * the app uses, including the proxy handler end to end.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateAgentKey } from "@/lib/api-keys";
import { handleProxyRequest } from "@/lib/ingest/proxy-handler";
import { createLedgerStore } from "@/lib/ingest/store";
import { createLogger } from "@/lib/logger";

const host = process.env.TEST_DATABASE_HOST;
const port = Number(process.env.TEST_DATABASE_PORT ?? 0);
const run = Boolean(host && port);

// Every connection acts as service_role, like the app's server.
const pool = run ? new pg.Pool({ host, port, user: "postgres", database: "postgres", max: 60, options: "-c role=service_role" }) : undefined;
const su = run ? new pg.Pool({ host, port, user: "postgres", database: "postgres", max: 4 }) : undefined;

const store = createLedgerStore(async (fn, payload) => {
  const { rows } = await pool!.query(`select public.${fn}($1::jsonb) as r`, [JSON.stringify(payload)]);
  return rows[0].r;
});
const silent = createLogger({}, () => undefined);

interface Fixture {
  orgId: string;
  agentId: string;
  key: string;
  keyHash: string;
}

async function fixture(opts: { subscription?: string | null; caps?: { agent?: boolean; period: "day" | "month"; limit: number }[] } = {}): Promise<Fixture> {
  const userId = randomUUID();
  const orgId = randomUUID();
  const agentId = randomUUID();
  const { key, hash, prefix } = generateAgentKey();
  await su!.query("insert into auth.users (id, email) values ($1, $2)", [userId, `${userId}@example.com`]);
  await su!.query("insert into public.organizations (id, name, created_by) values ($1, 'Test org', $2)", [orgId, userId]);
  await su!.query("insert into public.memberships (org_id, user_id, role) values ($1, $2, 'owner')", [orgId, userId]);
  await su!.query("insert into public.agents (id, org_id, name, created_by) values ($1, $2, 'bot', $3)", [agentId, orgId, userId]);
  await su!.query("insert into public.agent_api_keys (org_id, agent_id, key_hash, key_prefix, created_by) values ($1, $2, $3, $4, $5)", [orgId, agentId, hash, prefix, userId]);
  const status = opts.subscription === undefined ? "active" : opts.subscription;
  if (status) await su!.query("insert into public.subscriptions (org_id, status) values ($1, $2)", [orgId, status]);
  for (const c of opts.caps ?? []) {
    await su!.query("insert into public.caps (org_id, agent_id, period, limit_usd) values ($1, $2, $3, $4)", [orgId, c.agent ? agentId : null, c.period, c.limit]);
  }
  return { orgId, agentId, key, keyHash: hash };
}

async function counters(orgId: string) {
  const { rows } = await su!.query(
    "select coalesce(agent_id::text, 'org') as scope, period, spent_usd::float8 as spent, reserved_usd::float8 as reserved from public.spend_counters where org_id = $1 order by scope, period",
    [orgId],
  );
  return rows as { scope: string; period: string; spent: number; reserved: number }[];
}

const begin = (f: Fixture, over: Partial<Parameters<typeof store.proxyBegin>[0]> = {}) =>
  store.proxyBegin({
    key_hash: f.keyHash,
    provider: "anthropic",
    model: "claude-opus-5-5",
    est_prompt_tokens: 0,
    // Opus 5.5 output is $20/MTok, so 5,000 output tokens reserve exactly $0.10.
    est_output_tokens: 5000,
    rate_limit_per_minute: 100_000,
    reservation_ttl_seconds: 900,
    ...over,
  });

describe.skipIf(!run)("ledger (Postgres)", () => {
  beforeAll(async () => {
    await su!.query("select 1");
  });
  afterAll(async () => {
    await pool?.end();
    await su?.end();
  });

  it("reserves then settles the real cost on every counter", async () => {
    const f = await fixture({ caps: [{ agent: true, period: "day", limit: 5 }] });
    const b = await begin(f);
    expect(b).toMatchObject({ ok: true, estimate_usd: 0.1 });
    if (!b.ok) throw new Error("unreachable");
    expect((await counters(f.orgId)).every((c) => c.reserved === 0.1 && c.spent === 0)).toBe(true);

    // 1,000 input ($4/MTok) + 2,000 cache read ($0.20) + 500 output ($20) = 0.004 + 0.0004 + 0.01
    const s = await store.proxySettle({
      reservation_id: b.reservation_id,
      model: "claude-opus-5-5",
      charge: "actual",
      input_tokens: 1000,
      cached_input_tokens: 2000,
      cache_write_tokens: 0,
      cache_write_1h_tokens: 0,
      output_tokens: 500,
      status: "ok",
    });
    expect(s).toMatchObject({ ok: true, charged: "actual" });
    if (!s.ok) throw new Error("unreachable");
    expect(s.cost_usd).toBeCloseTo(0.0144, 10);
    for (const c of await counters(f.orgId)) {
      expect(c.reserved).toBe(0);
      expect(c.spent).toBeCloseTo(0.0144, 10);
    }
    // Settling twice is a no-op.
    expect(await store.proxySettle({ reservation_id: b.reservation_id, charge: "actual", input_tokens: 9e6, cached_input_tokens: 0, cache_write_tokens: 0, cache_write_1h_tokens: 0, output_tokens: 0, status: "ok" })).toMatchObject({ duplicate: true });
    const { rows } = await su!.query("select count(*)::int as n, sum(cost_usd)::float8 as cost from public.usage_events where org_id = $1", [f.orgId]);
    expect(rows[0]).toMatchObject({ n: 1 });
    expect(rows[0].cost).toBeCloseTo(0.0144, 10);
  });

  it("never lets concurrent requests exceed a cap", async () => {
    // $1.00 cap, $0.10 per request: exactly 10 of 50 simultaneous requests may pass.
    const f = await fixture({ caps: [{ agent: true, period: "day", limit: 1 }] });
    const results = await Promise.all(Array.from({ length: 50 }, () => begin(f)));
    const ok = results.filter((r) => r.ok);
    const blocked = results.filter((r) => !r.ok && r.error === "cap_exceeded");
    expect(ok).toHaveLength(10);
    expect(blocked).toHaveLength(40);
    const agentDay = (await counters(f.orgId)).find((c) => c.scope === f.agentId && c.period === "day");
    expect(agentDay?.reserved).toBeCloseTo(1, 10);
    // One alert for the cap, however many requests were refused.
    const { rows } = await su!.query("select count(*)::int as n from public.alert_outbox where org_id = $1", [f.orgId]);
    expect(rows[0].n).toBe(1);
  });

  it("enforces org-wide caps across agents", async () => {
    const f = await fixture({ caps: [{ period: "month", limit: 0.25 }] });
    const second = randomUUID();
    const k2 = generateAgentKey();
    await su!.query("insert into public.agents (id, org_id, name) values ($1, $2, 'bot2')", [second, f.orgId]);
    await su!.query("insert into public.agent_api_keys (org_id, agent_id, key_hash, key_prefix) values ($1, $2, $3, $4)", [f.orgId, second, k2.hash, k2.prefix]);
    const r = await Promise.all([begin(f), begin(f), begin({ ...f, keyHash: k2.hash }), begin({ ...f, keyHash: k2.hash })]);
    expect(r.filter((x) => x.ok)).toHaveLength(2);
    const denied = r.find((x) => !x.ok);
    expect(denied).toMatchObject({ error: "cap_exceeded", cap: { scope: "org", period: "month" } });
  });

  it("refuses bad keys, inactive subscriptions, unpriced models and rate limits", async () => {
    const f = await fixture();
    expect(await begin({ ...f, keyHash: "0".repeat(64) })).toMatchObject({ ok: false, error: "invalid_key" });
    expect(await begin(f, { model: "claude-opus-9" })).toMatchObject({ ok: false, error: "model_not_priced" });
    const lapsed = await fixture({ subscription: "canceled" });
    expect(await begin(lapsed)).toMatchObject({ ok: false, error: "subscription_inactive" });
    const none = await fixture({ subscription: null });
    expect(await begin(none)).toMatchObject({ ok: false, error: "subscription_inactive" });
    const limited = await fixture();
    const burst = await Promise.all(Array.from({ length: 5 }, () => begin(limited, { rate_limit_per_minute: 3 })));
    expect(burst.filter((x) => !x.ok && x.error === "rate_limited")).toHaveLength(2);
    // Revoked keys and archived agents stop working at once.
    await su!.query("update public.agent_api_keys set revoked_at = now() where key_hash = $1", [f.keyHash]);
    expect(await begin(f)).toMatchObject({ ok: false, error: "invalid_key" });
  });

  it("prices the long-context tier from the real prompt size", async () => {
    const f = await fixture();
    const b = await begin(f, { provider: "xai", model: "grok-4.7", est_output_tokens: 1 });
    if (!b.ok) throw new Error("begin failed");
    const s = await store.proxySettle({ reservation_id: b.reservation_id, model: "grok-4.7", charge: "actual", input_tokens: 250_000, cached_input_tokens: 0, cache_write_tokens: 0, cache_write_1h_tokens: 0, output_tokens: 1000, status: "ok" });
    // >= 200k prompt tokens: $4 in, $12 out per MTok, on all tokens.
    if (!s.ok) throw new Error("settle failed");
    expect(s.cost_usd).toBeCloseTo(0.25 * 4 + 0.001 * 12, 10);
  });

  it("ingests OTLP spans idempotently and queues an alert when a cap is reached", async () => {
    const f = await fixture({ caps: [{ agent: true, period: "day", limit: 0.01 }] });
    const span = {
      trace_id: "0af7651916cd43dd8448eb211c80319c",
      span_id: "b7ad6b7169203331",
      provider: "openai",
      model: "gpt-6.2-sol",
      input_tokens: 1000,
      cached_input_tokens: 0,
      cache_write_tokens: 0,
      cache_write_1h_tokens: 0,
      output_tokens: 1000,
      status: "ok" as const,
      duration_ms: 10,
      occurred_at: new Date().toISOString(),
    };
    const unpriced = { ...span, span_id: "c7ad6b7169203331", model: "gpt-unknown" };
    const old = { ...span, span_id: "d7ad6b7169203331", occurred_at: new Date(Date.now() - 40 * 86_400_000).toISOString() };
    const first = await store.ingestOtlp({ key_hash: f.keyHash, rate_limit_per_minute: 1000, spans: [span, unpriced, old] });
    expect(first).toEqual({ ok: true, accepted: 2, duplicates: 0, rejected: 1, unpriced: 1 });
    const second = await store.ingestOtlp({ key_hash: f.keyHash, rate_limit_per_minute: 1000, spans: [span, unpriced] });
    expect(second).toMatchObject({ accepted: 0, duplicates: 2 });
    // $2 in + $10 out per MTok: 0.002 + 0.01
    const agentDay = (await counters(f.orgId)).find((c) => c.scope === f.agentId && c.period === "day");
    expect(agentDay?.spent).toBeCloseTo(0.012, 10);
    const { rows } = await su!.query("select kind from public.alert_outbox where org_id = $1", [f.orgId]);
    expect(rows).toEqual([{ kind: "cap_reached" }]);
    // OTel spend now blocks the proxy for this agent.
    expect(await begin(f)).toMatchObject({ ok: false, error: "cap_exceeded" });
  });

  it("delivers and completes alerts through the outbox", async () => {
    const f = await fixture({ caps: [{ agent: true, period: "day", limit: 0.05 }] });
    await su!.query("insert into public.alert_settings (org_id, alert_emails) values ($1, '{}')", [f.orgId]);
    await begin(f); // $0.10 estimate > $0.05: blocked, alert queued
    const claimed = (await store.claimAlerts(100)).filter((a) => a.org_id === f.orgId);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ kind: "cap_blocked", org_name: "Test org", payload: { scope: "agent", agent_name: "bot", period: "day" } });
    // Claimed rows are leased: a second worker does not get them.
    expect((await store.claimAlerts(100)).filter((a) => a.org_id === f.orgId)).toHaveLength(0);
    await store.completeAlert({ id: claimed[0]!.id, channels_sent: [], done: true });
    const { rows } = await su!.query("select status from public.alert_outbox where id = $1", [claimed[0]!.id]);
    expect(rows[0].status).toBe("skipped");
  });

  it("releases reservations that never settle", async () => {
    const f = await fixture();
    const b = await begin(f, { reservation_ttl_seconds: 60 });
    if (!b.ok) throw new Error("begin failed");
    await su!.query("update public.reservations set expires_at = now() - interval '1 second' where id = $1", [b.reservation_id]);
    const m = await store.runMaintenance();
    expect(m.released_reservations).toBeGreaterThanOrEqual(1);
    expect((await counters(f.orgId)).every((c) => c.reserved === 0)).toBe(true);
    // A late settle still records the spend, without double-releasing.
    const s = await store.proxySettle({ reservation_id: b.reservation_id, charge: "estimate", input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, cache_write_1h_tokens: 0, output_tokens: 0, status: "ok" });
    expect(s).toMatchObject({ ok: true, charged: "estimate" });
    for (const c of await counters(f.orgId)) {
      expect(c.reserved).toBe(0);
      expect(c.spent).toBeCloseTo(0.1, 10);
    }
  });

  it("applies Stripe events idempotently and in order", async () => {
    const f = await fixture({ subscription: null });
    const ev = (id: string, created: number, status: string) => ({
      event_id: id, event_type: "customer.subscription.updated", event_created: created, org_id: f.orgId, customer_id: `cus_${f.orgId}`,
      subscription_id: `sub_${f.orgId}`, status, price_id: "price_1", current_period_end: 1767225600, cancel_at_period_end: false,
    });
    const apply = async (p: unknown) => (await pool!.query("select public.apply_stripe_event($1::jsonb) as r", [JSON.stringify(p)])).rows[0].r;
    await apply(ev(`evt_a_${f.orgId}`, 200, "active"));
    expect(await apply(ev(`evt_a_${f.orgId}`, 200, "active"))).toMatchObject({ duplicate: true });
    await apply(ev(`evt_old_${f.orgId}`, 100, "incomplete")); // older event arrives late: ignored
    const { rows } = await su!.query("select status from public.subscriptions where org_id = $1", [f.orgId]);
    expect(rows[0].status).toBe("active");
    expect(await begin(f)).toMatchObject({ ok: true });
    await apply(ev(`evt_b_${f.orgId}`, 300, "canceled"));
    expect(await begin(f)).toMatchObject({ ok: false, error: "subscription_inactive" });
  });

  it("proxy handler end to end: forwards, records cost, then blocks at the cap", async () => {
    // Opus 5.5: $4 in / $20 out per MTok. Cap $0.05; each request reserves 1,000 output tokens = $0.02 plus a tiny prompt.
    const f = await fixture({ caps: [{ agent: true, period: "day", limit: 0.05 }] });
    const upstream = vi.fn(async () => Response.json({ model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 900 } })) as unknown as typeof fetch;
    const deps = {
      store,
      fetch: upstream,
      logger: silent,
      defer: (t: () => Promise<void>) => void t(),
      config: { defaultMaxOutputTokens: 4096, maxBodyBytes: 1 << 20, upstreamTimeoutMs: 5000, reservationTtlSeconds: 900, rateLimitPerMinute: 1000 },
    };
    const call = () =>
      handleProxyRequest(
        new Request("https://ledger.test/api/v1/proxy/anthropic/v1/messages", {
          method: "POST",
          headers: { "x-agentledger-key": f.key, "x-api-key": "sk-ant-test", "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 1000, messages: [{ role: "user", content: "hi" }] }),
        }),
        "anthropic",
        ["v1", "messages"],
        deps,
      );
    expect((await call()).status).toBe(200);
    // Each call costs 100*4/1e6 + 900*20/1e6 = $0.0184. After one: 0.0184 + 0.02 fits under $0.05.
    expect((await call()).status).toBe(200);
    // After two: 0.0368 + 0.02 > 0.05, refused before reaching the provider.
    const third = await call();
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error: { code: string } }).error.code).toBe("cap_exceeded");
    expect(upstream).toHaveBeenCalledTimes(2);
    const { rows } = await su!.query("select count(*)::int as n, sum(cost_usd)::float8 as cost from public.usage_events where agent_id = $1", [f.agentId]);
    expect(rows[0].n).toBe(2);
    expect(rows[0].cost).toBeCloseTo(0.0368, 10);
  });
});
