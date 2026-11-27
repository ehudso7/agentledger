/**
 * Demo data: a demo user, an organization with an active (demo) subscription,
 * three agents with keys, caps, alert settings, and 30 days of model calls
 * ingested through the real ingestion function (so costs come from the
 * price table, exactly as in production).
 *
 *   SEED_EMAIL=you@example.com npm run seed
 *
 * Refuses to run against a non-local Supabase unless SEED_ALLOW_REMOTE=true.
 * The subscription row is marked demo (no Stripe objects are created).
 */
import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { generateAgentKey } from "../src/lib/api-keys";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const email = (process.env.SEED_EMAIL ?? "demo@agentledger.local").toLowerCase();

if (!url || !serviceKey) {
  console.error("Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (e.g. from `npx supabase status`).");
  process.exit(1);
}
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "0.0.0.0"].includes(host) && process.env.SEED_ALLOW_REMOTE !== "true") {
  console.error(`Refusing to seed ${host}. Set SEED_ALLOW_REMOTE=true to seed a non-local project.`);
  process.exit(1);
}

const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

async function must<T>(p: PromiseLike<{ data: T | null; error: { message: string } | null }>, what: string): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data as T;
}

const AGENTS = [
  { name: "support-bot", description: "Tier-1 support replies", models: [["anthropic", "claude-haiku-5-5"], ["openai", "gpt-6.1-sol"]] },
  { name: "research-agent", description: "Long-context research runs", models: [["anthropic", "claude-opus-5-5"], ["xai", "grok-4.7"]] },
  { name: "code-reviewer", description: "PR review", models: [["anthropic", "claude-sonnet-5-5"], ["openai", "gpt-6.2-sol"]] },
] as const;

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const rand = (min: number, max: number) => Math.floor(min + Math.random() * (max - min));

async function findOrCreateUser(): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const found = data.users.find((u) => u.email?.toLowerCase() === email);
    if (found) return found.id;
    if (data.users.length < 200) break;
  }
  const { data, error } = await db.auth.admin.createUser({ email, email_confirm: true });
  if (error || !data.user) throw new Error(`create user: ${error?.message}`);
  return data.user.id;
}

async function main() {
  const userId = await findOrCreateUser();
  const org = await must(db.from("organizations").insert({ name: "Demo Co", created_by: userId, onboarding_completed_at: new Date().toISOString() }).select("id").single<{ id: string }>(), "org");
  await must(db.from("memberships").insert({ org_id: org.id, user_id: userId, role: "owner" }), "membership");
  await must(
    db.from("subscriptions").insert({
      org_id: org.id,
      status: "active",
      stripe_subscription_id: `demo_sub_${org.id}`,
      current_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    }),
    "subscription",
  );
  await must(db.from("alert_settings").insert({ org_id: org.id, alert_emails: [email] }), "alert settings");
  await must(db.from("caps").insert({ org_id: org.id, agent_id: null, period: "month", limit_usd: 500, created_by: userId }), "org cap");

  const keys: string[] = [];
  for (const [i, a] of AGENTS.entries()) {
    const agent = await must(db.from("agents").insert({ org_id: org.id, name: a.name, description: a.description, created_by: userId }).select("id").single<{ id: string }>(), "agent");
    const k = generateAgentKey();
    await must(db.from("agent_api_keys").insert({ org_id: org.id, agent_id: agent.id, key_hash: k.hash, key_prefix: k.prefix, label: "seed", created_by: userId }), "key");
    keys.push(`${a.name}: ${k.key}`);
    await must(db.from("caps").insert({ org_id: org.id, agent_id: agent.id, period: "day", limit_usd: [5, 25, 10][i], created_by: userId }), "agent cap");

    // 30 days of calls, more on weekdays, up to now.
    const spans = [];
    for (let d = 29; d >= 0; d--) {
      const dayStart = Date.now() - d * 86_400_000;
      const weekday = new Date(dayStart).getUTCDay() % 6 !== 0;
      for (let c = 0; c < rand(weekday ? 15 : 4, weekday ? 40 : 10); c++) {
        const [provider, model] = a.models[rand(0, a.models.length)]!;
        const at = d === 0 ? Date.now() - rand(0, 6 * 3_600_000) : dayStart - rand(0, 86_400_000);
        const input = rand(800, a.name === "research-agent" ? 60_000 : 6_000);
        spans.push({
          trace_id: hex(16),
          span_id: hex(8),
          provider,
          model,
          input_tokens: input,
          cached_input_tokens: Math.random() < 0.4 ? rand(0, input) : 0,
          cache_write_tokens: 0,
          cache_write_1h_tokens: 0,
          output_tokens: rand(100, 2_500),
          status: Math.random() < 0.02 ? "error" : "ok",
          duration_ms: rand(400, 30_000),
          occurred_at: new Date(at).toISOString(),
        });
      }
    }
    for (let i2 = 0; i2 < spans.length; i2 += 1000) {
      const r = await must(db.rpc("ingest_otlp", { p: { key_hash: k.hash, rate_limit_per_minute: 1000, spans: spans.slice(i2, i2 + 1000) } }), "ingest");
      console.log(`${a.name}: ${JSON.stringify(r)}`);
    }
  }

  console.log(`\nSeeded org "Demo Co" (${org.id}) for ${email}. Sign in with that email (local Supabase: Inbucket/Mailpit shows the link).`);
  console.log("Agent keys (shown once):");
  for (const k of keys) console.log(`  ${k}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
