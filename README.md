# AgentLedger

Hard spend caps on AI agents, with real-time cost attribution.

Teams register agents, send their model calls through AgentLedger (a drop-in proxy, or OpenTelemetry traces), and see exactly where the money goes: spend today and this month, by agent, by model, per day. They set daily or monthly dollar caps per agent or per organization. When a call would break a cap, the proxy refuses it with HTTP 429 (`cap_exceeded`) and a Slack/email alert goes out.

Stack: Next.js 15 (App Router) + TypeScript, Supabase (Auth, Postgres, Realtime), Stripe Billing, Tailwind + shadcn/ui-style components. Deploys to Vercel + Supabase.

**Status:** MVP code, tested locally (lint, typecheck, 56 unit tests, SQL tests, 10 Postgres integration tests, production build). Not yet deployed: no Supabase project, Stripe products, Vercel project or Resend domain has been created. See [Before launch](#before-launch).

---

## Contents

1. [MVP scope](#mvp-scope)
2. [Architecture and decisions](#architecture-and-decisions)
3. [Local setup](#local-setup)
4. [Environment variables](#environment-variables)
5. [Connecting an agent](#connecting-an-agent)
6. [Deployment (Vercel + Supabase + Stripe)](#deployment)
7. [Monitoring and operations](#monitoring-and-operations)
8. [Model pricing](#model-pricing)
9. [Testing](#testing)
10. [Known limitations](#known-limitations)
11. [Before launch](#before-launch)
12. [Project layout](#project-layout)

---

## MVP scope

| # | Feature | Where |
|---|---|---|
| 1 | Supabase Auth, email magic link | `src/app/login`, `src/app/auth/callback` |
| 2 | Organizations and team members (owner / admin / member, invite links) | `src/app/(app)/orgs`, `src/app/(app)/team` |
| 3 | Agent registration, one or more API keys per agent (shown once, stored hashed) | `src/app/(app)/agents` |
| 4 | Cost ingestion: proxy for OpenAI, Anthropic, xAI + OTLP/HTTP JSON receiver; per-call cost from a dated, DB-editable price table | `src/lib/ingest`, `src/app/api/v1` |
| 5 | Real-time dashboard: today, this month, by agent, by model, 30-day daily chart | `src/app/(app)/dashboard` |
| 6 | Hard caps (daily/monthly, per agent or per org): 429 on the proxy + Slack/email alert | `supabase/migrations/*functions.sql`, `src/lib/alerts.ts` |
| 7 | Log view of the last 100 calls, CSV export | `src/app/(app)/logs`, `src/app/api/logs/export` |
| 8 | Stripe Checkout for the $149/month plan; app gated on an active subscription | `src/app/(app)/billing`, `src/app/api/stripe/webhook` |
| 9 | 3-step onboarding: create agent, copy proxy/OTel config, set first cap | `src/app/(app)/onboarding` |

Also included because production needs them: in-app AI support concierge (all customer contact goes through it, with human handoff), rate limiting, health check, maintenance cron, structured logs, CI.

Non-goals, deliberately not built: policy engine, multi-provider routing, audit-compliance features, mobile app.

---

## Architecture and decisions

```
 agent (OpenAI / Anthropic / xAI SDK)          agent with OpenTelemetry
        │ base URL = AgentLedger proxy                 │ OTLP/HTTP JSON
        ▼                                              ▼
 /api/v1/proxy/{provider}/...                  /api/v1/otlp/v1/traces
   1. hash key, proxy_begin()  ── reserve ──┐    parse GenAI spans,
   2. forward to provider                   │    ingest_otlp()  (idempotent)
   3. read usage (JSON or SSE)              │          │
   4. proxy_settle() ── real cost ──────────┤          │
        │                                   ▼          ▼
        │                        Postgres (Supabase): spend_counters, usage_events,
        │                        spend_daily, caps, reservations, alert_outbox
        │                                   │
        ▼                                   ├── Realtime → dashboard refresh
   provider response,               alert_outbox → Slack webhook / Resend email
   streamed through untouched        (delivered right after the call, retried by cron)
```

### Decision 1: ingestion lives in the Next.js app, not in a custom OTel Collector processor

The spec allowed "OpenTelemetry collector + custom processor" or "a simple proxy endpoint". AgentLedger implements both ingestion paths **inside the Next.js app**, and does not ship a custom Collector processor.

Why:

- **Caps need a synchronous decision before the call.** Only a proxy can refuse a call before it costs money. Traces arrive after the call has already run, so a Collector processor could attribute cost but never enforce a hard cap.
- **One source of truth for pricing.** Cost is computed in Postgres from `model_prices` for both paths. A Collector processor would need its own copy of prices (and redeploys when they change).
- **Less to operate.** A custom processor means a Go build of the Collector, a separate service to host, scale, secure and monitor. The app already runs on Vercel.
- **Collectors still work.** SDKs that only export protobuf or gRPC can point a *stock* OpenTelemetry Collector at AgentLedger using its `otlphttp` exporter with `encoding: json` (snippet in onboarding and below). No custom code in the Collector.

Trade-off: OTLP protobuf is not accepted directly (HTTP 415 with instructions). Adding protobuf would need the OTLP `.proto` definitions and a decoder dependency; the Collector route covers it without either.

### Decision 2: caps stay correct under concurrency (reserve, then settle, in Postgres)

A naive "check spent < cap, then add cost later" lets N concurrent requests all pass the check. AgentLedger instead does this in a single Postgres function call per request:

1. `proxy_begin` estimates the request's maximum cost (prompt ≈ request bytes ÷ 4, output = the request's `max_tokens` / `max_completion_tokens` / `max_output_tokens`, else `PROXY_DEFAULT_MAX_OUTPUT_TOKENS`, times `n`).
2. It **row-locks the four counters** the request touches (org-day, org-month, agent-day, agent-month), always in id order so concurrent requests cannot deadlock.
3. For every enabled cap in scope it checks `spent + reserved + estimate <= limit`. If any fails, it refuses (`cap_exceeded`) and queues an alert.
4. Otherwise it adds the estimate to `reserved_usd` on all four counters and records a reservation. Commit.
5. After the provider answers, `proxy_settle` swaps the reservation for the real cost, under the same locks, and records the call.

The integration test fires 50 simultaneous requests at a $1.00 cap with a $0.10 estimate each: exactly 10 pass, 40 are refused, and exactly one alert is queued.

Consequences to know:

- Spend can exceed a cap only if a call's real cost is higher than its estimate (for example an OpenAI call with no max-tokens setting that writes more than `PROXY_DEFAULT_MAX_OUTPUT_TOKENS`). Setting max tokens on requests makes caps exact.
- A request whose *estimate alone* exceeds the remaining budget is refused even if it might have cost less. The error says so and gives the numbers.
- All requests of one organization serialize briefly on the org counter rows. That is fine for MVP volumes (each lock is held for one short transaction); very high per-org throughput would call for sharded counters.
- **Fails closed:** if the database is unreachable the proxy returns 503 and does not forward, because forwarding would silently disable the caps.
- Reservations that never settle (crashed function) are released after `PROXY_RESERVATION_TTL_SECONDS` by `run_maintenance()`, which pg_cron runs inside Postgres every minute (migration `20261127000500`). If that settle later arrives anyway, the spend is still recorded.

### Decision 3: money and pricing

- All amounts are `numeric` (exact decimal) in Postgres, never floats. Prices are USD per 1M tokens.
- Cost buckets: uncached input, cache reads, 5-minute cache writes, 1-hour cache writes (Anthropic), output (reasoning tokens are output).
- Long-context tiers are rows with `min_prompt_tokens` (xAI ≥ 200k prompt tokens, Claude Haiku 5.5 > 100k). The tier is picked from the request's real prompt size.
- Price history: `set_model_price()` closes the current row and opens a new one, so past costs never change when prices do.
- Model matching is exact, or the id plus a snapshot suffix (`claude-haiku-4-5-20251001`, `gpt-6.2-sol-2026-03-05`). An unknown sibling such as `claude-opus-5-9` is **not** priced as `claude-opus-5`. The proxy refuses unpriced models (422) so a cap can never be bypassed by a model AgentLedger can't price; OTel spans for unpriced models are stored with a null cost and flagged on the dashboard.

### Decision 4: security model

- **RLS on every table.** API roles start with no privileges; grants and policies are added per table. Members read their org; owners/admins write. Server-only tables (reservations, outbox, rate limits, Stripe events) have no API grants at all. SQL tests cover cross-org isolation, member write attempts, key-hash access and anon access.
- **Agent keys:** `al_live_` + 256 random bits, shown once, stored as SHA-256 (the right hash for high-entropy secrets). The hash column is not readable through the API even by admins. Revoking a key or archiving an agent takes effect on the next request.
- **Provider keys are never stored.** Clients send their own OpenAI/Anthropic/xAI key as usual; the proxy forwards only an allow-list of headers (`authorization`, `x-api-key`, `anthropic-version`, ...). Cookies and the AgentLedger key are never forwarded. Only listed endpoints are proxied, so it can't be used as an open relay.
- **Ingestion is idempotent:** OTel spans dedupe on (agent, trace id, span id); proxy calls on their reservation id; Stripe webhooks on event id with an event-time ordering guard.
- **Rate limiting** in Postgres (shared across serverless instances): per agent for proxy and OTLP, per user for the concierge.
- **Stripe webhooks** are verified against the raw body before anything is read.
- **Slack URLs** must be `https://hooks.slack.com/services/...` (checked in the app and in the database); outbound alert calls refuse redirects and time out after 10 s. Agent names are escaped in Slack messages; CSV exports neutralise spreadsheet formulas.
- Structured logs never include keys, prompts or completions; a redactor drops key-like fields.
- The service-role Supabase key is used only in server code (`import "server-only"`).

### Decision 5: customer contact goes through an AI concierge

The Help page is an AI assistant (Claude via the official Anthropic SDK). It answers setup and product questions from a fixed system prompt. Billing changes, cancellations, refunds, account security and data requests are detected and handed to a person through the `support_handoffs` table without the model being called; the user is told the team will reply by email. The assistant is told never to accept API keys. There is no public contact form or support email address in the product.

---

## Local setup

Prerequisites: Node.js 20.11+ (22 recommended), Docker (for the local Supabase stack), a Stripe account in test mode (optional for local work).

```bash
npm install
cp .env.example .env.local

# Local Supabase (Postgres, Auth, Realtime, email catcher)
npx supabase init          # once; keeps the existing supabase/migrations
npx supabase start         # prints the API URL, anon key and service_role key
npx supabase db reset      # applies supabase/migrations
```

Put the printed values in `.env.local` (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`). In `supabase/config.toml`, under `[auth]`, set `site_url = "http://localhost:3000"` and add `"http://localhost:3000/auth/callback"` to `additional_redirect_urls`, then `npx supabase stop && npx supabase start`.

```bash
npm run seed               # demo org, 3 agents with keys, caps, 30 days of usage
npm run dev                # http://localhost:3000
```

Sign in with `SEED_EMAIL` (default `demo@agentledger.local`); the magic link appears in the local email catcher that `supabase start` lists. The seeded organization has a demo subscription row, so the dashboard opens without Stripe.

Billing locally: create a test-mode product with a $149/month recurring price, put its `price_...` id in `STRIPE_PRICE_ID`, then forward webhooks with the Stripe CLI and use the `whsec_...` it prints:

```bash
stripe listen --forward-to localhost:3000/api/stripe/webhook
```

---

## Environment variables

All are validated at first use (`src/lib/env.ts`); a missing required value fails with a list of what is wrong.

| Variable | Required | Purpose |
|---|---|---|
| `NEXT_PUBLIC_APP_URL` | yes | Public base URL, no trailing slash. Magic links, Stripe redirects, setup snippets. |
| `NEXT_PUBLIC_SUPABASE_URL` | yes | Supabase API URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | yes | Supabase anon (publishable) key. |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Server only. Ledger RPCs, billing sync, alerts. |
| `STRIPE_SECRET_KEY` | for billing | `sk_test_...` in development. |
| `STRIPE_WEBHOOK_SECRET` | for billing | Signing secret of the webhook endpoint. |
| `STRIPE_PRICE_ID` | for billing | The $149/month recurring price. |
| `STRIPE_TRIAL_DAYS` | no | Free trial on new subscriptions (0). Promotion codes are also accepted at Checkout, e.g. a 100%-off first month. |
| `RESEND_API_KEY`, `ALERT_FROM_EMAIL` | for email alerts | Resend API key and a verified sender. |
| `CRON_SECRET` | yes in production | Bearer secret Vercel Cron sends to `/api/cron/maintenance`. |
| `ANTHROPIC_API_KEY` | for the concierge | Help-page assistant. Without it the page says it isn't configured; handoffs still work. |
| `CONCIERGE_MODEL` | no | Default `claude-opus-5-5`. Change if you want a cheaper model for support. |
| `PROXY_DEFAULT_MAX_OUTPUT_TOKENS` | no | Output estimate when a request sets no max (4096). |
| `PROXY_MAX_BODY_BYTES` | no | Request body limit (10 MB). |
| `PROXY_UPSTREAM_TIMEOUT_MS` | no | Provider timeout (600000). Keep at or below the function's `maxDuration`. |
| `PROXY_RESERVATION_TTL_SECONDS` | no | When unsettled reservations are released (900). |
| `RATE_LIMIT_PROXY_PER_MINUTE` / `RATE_LIMIT_OTLP_PER_MINUTE` | no | Per agent (600 / 120). |
| `OTLP_MAX_BODY_BYTES` | no | Decompressed OTLP body limit (5 MB). |
| `LOG_LEVEL` | no | `debug`, `info` (default), `warn`, `error`. |

---

## Connecting an agent

Create an agent; copy its key (shown once). Then either:

**Proxy (enforces caps).** Change the SDK base URL and add one header. The provider key is passed through.

| Provider | Base URL | Proxied endpoints |
|---|---|---|
| OpenAI | `{APP_URL}/api/v1/proxy/openai/v1` | `chat/completions`, `responses` |
| Anthropic | `{APP_URL}/api/v1/proxy/anthropic` | `v1/messages` |
| xAI (Grok) | `{APP_URL}/api/v1/proxy/xai/v1` | `chat/completions` |

```ts
const openai = new OpenAI({
  baseURL: `${APP_URL}/api/v1/proxy/openai/v1`,
  defaultHeaders: { "x-agentledger-key": process.env.AGENTLEDGER_KEY },
});
```

Streaming works and is passed through byte for byte. For Chat Completions streams the proxy sets `stream_options.include_usage = true` so the final chunk carries usage (clients then see one extra chunk with empty `choices`, which the official SDKs handle). If a stream ends without usage (for example the client disconnects), the reserved estimate is charged and the log row is marked "est.".

Refusals use the provider SDKs' error shape (`error.type`, `error.message`). `cap_exceeded` responses carry `x-should-retry: false` so the official SDKs don't auto-retry, and `x-agentledger-cap-resets-at`.

| Status | Code | Meaning |
|---|---|---|
| 401 | `invalid_agentledger_key` | Missing, revoked, or agent archived |
| 402 | `subscription_inactive` | Organization has no active subscription |
| 422 | `model_not_priced` | No price for this model, so caps can't be enforced |
| 429 | `cap_exceeded` | A cap would be exceeded; body includes the cap and amounts |
| 429 | `rate_limited` | Per-agent rate limit (retry after 60 s) |
| 503 | `ledger_unavailable` | Database unreachable; the call was not sent |

**OpenTelemetry (attribution and alerts; cannot block).**

```
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT={APP_URL}/api/v1/otlp/v1/traces
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_TRACES_HEADERS=x-agentledger-key=al_live_...
```

For protobuf/gRPC-only SDKs, run a stock Collector:

```yaml
exporters:
  otlphttp/agentledger:
    traces_endpoint: ${APP_URL}/api/v1/otlp/v1/traces
    encoding: json
    headers:
      x-agentledger-key: ${env:AGENTLEDGER_KEY}
```

A span is counted when it has `gen_ai.usage.input_tokens` and/or `gen_ai.usage.output_tokens` (older `prompt_tokens`/`completion_tokens` names accepted), a model (`gen_ai.response.model`, else `gen_ai.request.model`) and a provider (`gen_ai.provider.name`, else `gen_ai.system`, else inferred from the model name). Cache counts are read from `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens` (or `agentledger.usage.cached_input_tokens` / `agentledger.usage.cache_write_input_tokens`), and `input_tokens` is treated as the total prompt including them. Put usage attributes only on the model-call span, not on parent spans that sum children. Spans older than 35 days are rejected. Spend recorded via OTel counts toward caps, so a cap reached through OTel traffic blocks that agent's later proxy calls.

---

## Deployment

### 1. Supabase

1. Create a project (choose the region nearest your Vercel region).
2. Apply the migrations: `npx supabase link --project-ref <ref>` then `npx supabase db push`.
3. Auth → URL configuration: Site URL `https://<your domain>`, redirect URL `https://<your domain>/auth/callback`. Enable the Email provider (magic link). Configure custom SMTP before launch; the built-in sender is heavily rate-limited.
4. Realtime: the migration adds `usage_events` to the `supabase_realtime` publication. Confirm under Database → Publications.
5. Copy the API URL, anon key and service-role key.
6. Run the Supabase security and performance advisors and review any findings. On the first deployment (2026-11-27) they flagged per-row `auth.uid()` calls in RLS policies and unindexed cascading foreign keys; migration `20261127000400` fixes both. The remaining notices are intentional: server-only tables have RLS with no policies (no API access), and the five signed-in RPCs are security definer by design and check membership themselves.
7. pg_cron must be available (it is on Supabase). Migration `20261127000500` schedules `agentledger-maintenance`; check it under Database → Cron, or `select * from cron.job_run_details order by start_time desc limit 5;`.

### 2. Stripe

1. Create the product "AgentLedger" with a recurring price of $149.00/month. Copy the `price_...` id.
2. Add a webhook endpoint `https://<your domain>/api/stripe/webhook` with events `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`. Copy the signing secret.
3. Enable the Customer Portal (Settings → Billing → Customer portal) so "Manage billing" works.
4. For the "first month free" offer: create a 100%-off, once-duration coupon with a promotion code (Checkout accepts promotion codes), or set `STRIPE_TRIAL_DAYS=30`.

Do the above in test mode first and run a full checkout with a test card before switching keys to live.

### 3. Resend (email alerts)

Verify a sending domain and create an API key. Set `RESEND_API_KEY` and `ALERT_FROM_EMAIL`.

### 4. Vercel

1. Import the repository. Framework: Next.js. Node 22.
2. Set every variable from the table above for Production (and Preview, with test-mode Stripe and a separate Supabase project for previews).
3. Scheduled work is split so it runs on any Vercel plan. pg_cron (inside Supabase) runs `run_maintenance()` every minute: it releases stuck reservations and prunes rate-limit buckets. `vercel.json` calls `/api/cron/maintenance` once a day to sweep alert retries; alerts are also delivered right after the request that queues them and retried whenever any later request delivers alerts. On a paid Vercel plan you can set that schedule to `*/5 * * * *` for faster retries. Set `CRON_SECRET`.
   - If the Supabase project lives in a Vercel-managed Supabase org, connect it to the Vercel project (Vercel project → Storage → Connect). That injects the Supabase URL, anon key and service-role key; check the injected names match the table above (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`) and add any that are missing.
4. The proxy route sets `maxDuration = 300` seconds. Long streamed generations need a plan that allows it; raise it (and `PROXY_UPSTREAM_TIMEOUT_MS`) if your plan permits longer.
5. Deploy, then sign up through the app, subscribe with a test card, and run the curl snippet from onboarding to see the first call on the dashboard.

### Rollback

- App: redeploy the previous Vercel deployment ("Promote to Production").
- Database: migrations are additive. To roll back a function change, re-apply the previous version of the migration's `create or replace function`. Take a backup (Supabase daily backups or PITR on paid plans) before applying new migrations to production.

---

## Monitoring and operations

**Health:** `GET /api/health` returns 200 with database latency or 503. Point an uptime monitor at it.

**Logs:** every request writes one JSON line (`ts`, `level`, `msg`, `request_id`, ids, amounts). Add a Vercel log drain to your log platform and alert on:

| Log `msg` | Level | Meaning / action |
|---|---|---|
| `ledger_unavailable` | error | Proxy refused calls because the DB was unreachable. Page someone. |
| `settle_failed` | error | A call's cost could not be recorded after 3 tries; its reservation will be released by cron and the spend is missing. Investigate the DB. |
| `otlp_ingest_failed` | error | OTLP batch not stored (exporters retry). |
| `stripe_webhook_failed` | error | Stripe will retry; check the error and the Stripe dashboard's webhook log. |
| `alert_delivery_failed` | warn | Slack/email delivery failed; retried with backoff up to 8 attempts. |
| `cron_maintenance_failed` | error | Maintenance did not run. |
| `proxy_denied` with `reason=cap_exceeded` | info | Expected; useful as a business metric. |

**Database checks** (SQL editor):

```sql
-- Alerts stuck or failed
select status, count(*) from alert_outbox group by status;
-- Reservations open longer than the TTL (cron not running?)
select count(*) from reservations where status = 'open' and expires_at < now();
-- Unpriced spend this month (missing model prices)
select provider, model, sum(unpriced_count) from spend_daily
where day >= date_trunc('month', now())::date and unpriced_count > 0 group by 1, 2;
-- Open support handoffs from the concierge
select created_at, topic, org_id from support_handoffs where status = 'open' order by created_at;
```

**Runbook: a customer says a cap didn't stop spend.** Check `usage_events` for the agent: `source = 'otlp'` rows are after-the-fact and cannot be blocked; rows with `usage_estimated` show calls without reported usage; compare `spend_counters` for the period with the cap. Calls without a max-tokens setting can overshoot by up to the difference between the real output and `PROXY_DEFAULT_MAX_OUTPUT_TOKENS`.

**Support handoffs** land in `support_handoffs`. Someone must read that table (or wire it to a ticketing tool) before launch.

---

## Model pricing

Seeded by `supabase/migrations/20261127000200_pricing_seed.sql` from each provider's own pricing page, read on **2026-11-27**:

- OpenAI: https://developers.openai.com/api/docs/pricing (Standard tier)
- Anthropic: https://platform.claude.com/docs/en/about-claude/pricing (model ids from https://platform.claude.com/docs/en/models/overview and the model ids page)
- xAI: https://docs.x.ai/developers/models.md

Seeded models: OpenAI `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra`, `gpt-6.1-sol`, `chat-latest`, `gpt-6.1-terra`*, `gpt-6-luna`*; Anthropic `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` (two tiers), `claude-opus-5`, `claude-opus-4-8`, `claude-opus-4-7`, `claude-opus-4-6`, `claude-sonnet-5`, `claude-sonnet-4-6`, `claude-haiku-4-5`, `claude-fable-5-1`*, `claude-fable-5`*; xAI `grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-4.20-0309-reasoning`, `grok-4.20-0309-non-reasoning`, `grok-4.20-multi-agent-0309` (each with its ≥200k tier).

Rows marked `verified = false` (\*) and shown as "unverified" on the Caps page:

- `gpt-6.1-terra`, `gpt-6-luna`: listed only in the page's unlabelled "All models" table, so it is not confirmed these are Standard-tier prices.
- `claude-fable-5-1`, `claude-fable-5`: prices are on the pricing page, but the API ids came from Anthropic's SDK model table, not from the pages read.

Other pricing facts not confirmed and therefore not modelled:

- OpenAI's page has a Short/Long context toggle whose Long view could not be read. If OpenAI charges more above some context length, those calls are currently priced at the standard rate.
- OpenAI lists prompt-cache **write** prices (30m and 12h). The proxy does not read a cache-write count from OpenAI usage because the field name wasn't verified; if OpenAI bills writes separately, those are under-counted.
- Anthropic 1-hour cache writes are priced at 2× base input, per Anthropic's prompt-caching page.
- Batch, priority/fast mode, data-residency uplifts and tool charges (e.g. web search) are not modelled.

Changing a price (keeps history):

```sql
select set_model_price('{"provider":"openai","model_id":"gpt-6.2-sol","input":2.00,"cached_input":0.10,
  "cache_write":2.50,"output":10.00,"source_url":"https://developers.openai.com/api/docs/pricing","verified":true}');
```

Re-check the three pages monthly and whenever a provider announces a model.

---

## Testing

```bash
npm run lint
npm run typecheck
npm test            # unit tests (no network, no database)
npm run test:db     # starts a throwaway Postgres 16, applies migrations, runs SQL + integration tests
npm run check       # all of the above
npm run build
```

`test:db` needs Postgres 16 server binaries (`/usr/lib/postgresql/16/bin`, override with `PGBIN`) and no Docker. It runs:

- `tests/sql/10_rls.sql`: cross-org isolation, member/admin permissions, key-hash and server-table lockdown, anon access.
- `tests/sql/20_pricing.sql`: model matching, tiers, cost math, price history.
- `tests/integration/ledger.test.ts`: reserve/settle accounting, **50 concurrent requests against one cap**, org-wide caps across agents, refusal reasons, long-context tier pricing, idempotent OTLP ingestion, alert outbox leasing, stale-reservation release, Stripe event idempotency and ordering, and the proxy handler end to end until it returns 429.

Unit tests cover usage parsing for each provider (JSON and streamed SSE, chunk boundaries, CRLF), OTLP parsing, estimates, the proxy handler (header allow-list, streaming pass-through, client disconnect, provider errors, fail-closed), OTLP handler (gzip, size limits), alert delivery and partial retries, Stripe signature verification and event mapping, CSV injection, redirects and the concierge's handoff rules.

CI (`.github/workflows/ci.yml`) runs all of it on every push and pull request.

Not covered by automated tests: the React pages (no browser tests yet), the seed script and Supabase Auth/Realtime themselves (they need a running Supabase stack).

---

## Known limitations

- Spend periods are UTC days and months; organizations can't choose a time zone yet.
- OTLP accepts JSON only (protobuf via a stock Collector).
- Proxy covers chat/messages/responses endpoints only (no embeddings, images, audio, batch).
- Prices are first-party list prices; Bedrock/Azure/Vertex-hosted models report a different provider and are stored unpriced.
- Invitations produce a link to share; AgentLedger doesn't email invitations.
- An alert is sent once per cap, period and limit value. Raising a cap's limit re-arms it.
- The concierge's handoff detection is keyword-based; ambiguous wording may reach the model instead, which is instructed to offer a handoff.

## Before launch

1. Create the Supabase project, Stripe product/price/webhook/portal and Resend domain (all in test mode first), and set the env vars in Vercel.
2. Re-verify the seeded prices on the three pricing pages, and resolve the unverified rows above.
3. Have a lawyer review Terms of Service and a Privacy Policy (the app stores customer usage metadata, never prompts or completions), and add them to the landing page.
4. Decide who reads `support_handoffs`, and how quickly.
5. Add the log-drain alerts listed under Monitoring and an uptime check on `/api/health`.
6. Run one end-to-end checkout with a test card and a capped agent hitting 429.

---

## Project layout

```
src/
  app/
    (app)/            signed-in pages: dashboard, agents, caps, logs, team, settings (alerts), billing, onboarding, support, orgs/new
    api/v1/proxy/     provider proxy route
    api/v1/otlp/      OTLP/HTTP JSON receiver
    api/stripe/       webhook
    api/cron/         maintenance (Vercel Cron)
    api/logs/export   CSV
    api/concierge     in-app assistant
    api/health        health check
    auth/, login/, invite/
  lib/
    ingest/           proxy handler, OTLP handler, usage parsing, SSE, estimates, providers, ledger store
    alerts.ts         Slack/email delivery from the outbox
    stripe.ts         webhook event mapping
    concierge.ts      assistant prompt, handoff rules
    supabase/         server, browser, admin and middleware clients
    env.ts, logger.ts, api-keys.ts, csv.ts, context.ts
  components/         UI primitives (shadcn/ui style) and app components
supabase/migrations/  schema + RLS, ledger functions, price seed, support RPCs
scripts/              seed.ts, test-db.sh
tests/                unit/, integration/, sql/
```
