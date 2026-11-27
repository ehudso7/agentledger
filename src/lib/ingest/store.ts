import { z } from "zod";
import type { ParsedSpan } from "./otlp";

/**
 * The ledger's database boundary. Production uses Supabase RPC
 * (supabase-store.ts); tests call the same SQL functions over a plain
 * Postgres connection, so both paths exercise the real cap logic.
 */

export type DenyReason =
  | "invalid_key"
  | "subscription_inactive"
  | "rate_limited"
  | "model_not_priced"
  | "cap_exceeded"
  | "invalid_request";

const capInfo = z.object({
  cap_id: z.string(),
  scope: z.enum(["org", "agent"]),
  period: z.enum(["day", "month"]),
  limit_usd: z.coerce.number(),
  spent_usd: z.coerce.number(),
  reserved_usd: z.coerce.number(),
  estimate_usd: z.coerce.number(),
  resets_at: z.string(),
});
export type CapInfo = z.infer<typeof capInfo>;

const denied = z.object({
  ok: z.literal(false),
  error: z.enum(["invalid_key", "subscription_inactive", "rate_limited", "model_not_priced", "cap_exceeded", "invalid_request", "unknown_reservation"]),
  cap: capInfo.optional(),
});

export const proxyBeginResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    reservation_id: z.string(),
    org_id: z.string(),
    agent_id: z.string(),
    estimate_usd: z.coerce.number(),
  }),
  denied,
]);
export type ProxyBeginResult = z.infer<typeof proxyBeginResult>;

export const proxySettleResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    duplicate: z.boolean().optional(),
    cost_usd: z.coerce.number().optional(),
    charged: z.enum(["actual", "estimate", "none"]).optional(),
    alerts_queued: z.number().optional(),
  }),
  denied,
]);
export type ProxySettleResult = z.infer<typeof proxySettleResult>;

export const ingestResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), accepted: z.number(), duplicates: z.number(), rejected: z.number(), unpriced: z.number() }),
  denied,
]);
export type IngestResult = z.infer<typeof ingestResult>;

export interface ProxyBeginInput {
  key_hash: string;
  provider: string;
  model: string;
  est_prompt_tokens: number;
  est_output_tokens: number;
  rate_limit_per_minute: number;
  reservation_ttl_seconds: number;
}

export interface ProxySettleInput {
  reservation_id: string;
  model?: string;
  charge: "actual" | "estimate" | "none";
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  status: "ok" | "error";
  http_status?: number;
  duration_ms?: number;
}

export interface IngestInput {
  key_hash: string;
  rate_limit_per_minute: number;
  spans: ParsedSpan[];
}

export interface ClaimedAlert {
  id: string;
  org_id: string;
  org_name: string;
  kind: "cap_reached" | "cap_blocked" | "test";
  payload: Record<string, unknown>;
  attempts: number;
  channels_sent: string[];
  slack_webhook_url: string | null;
  alert_emails: string[];
}

export const claimedAlerts = z.array(
  z.object({
    id: z.string(),
    org_id: z.string(),
    org_name: z.string(),
    kind: z.enum(["cap_reached", "cap_blocked", "test"]),
    payload: z.record(z.string(), z.unknown()),
    attempts: z.number(),
    channels_sent: z.array(z.string()),
    slack_webhook_url: z.string().nullable(),
    alert_emails: z.array(z.string()),
  }),
);

export interface LedgerStore {
  proxyBegin(input: ProxyBeginInput): Promise<ProxyBeginResult>;
  proxySettle(input: ProxySettleInput): Promise<ProxySettleResult>;
  ingestOtlp(input: IngestInput): Promise<IngestResult>;
}

export interface AlertStore {
  claimAlerts(limit: number): Promise<ClaimedAlert[]>;
  completeAlert(input: { id: string; channels_sent: string[]; done: boolean; error?: string }): Promise<void>;
}

export interface MaintenanceStore {
  runMaintenance(): Promise<{ released_reservations: number; pruned_buckets: number }>;
}

/** Calls a jsonb-in/jsonb-out SQL function. Implemented by each backend. */
export type RpcCaller = (fn: string, payload: unknown) => Promise<unknown>;

export function createLedgerStore(rpc: RpcCaller): LedgerStore & AlertStore & MaintenanceStore {
  return {
    async proxyBegin(input) {
      return proxyBeginResult.parse(await rpc("proxy_begin", input));
    },
    async proxySettle(input) {
      return proxySettleResult.parse(await rpc("proxy_settle", input));
    },
    async ingestOtlp(input) {
      return ingestResult.parse(await rpc("ingest_otlp", input));
    },
    async claimAlerts(limit) {
      return claimedAlerts.parse(await rpc("claim_alerts", { limit }));
    },
    async completeAlert(input) {
      await rpc("complete_alert", input);
    },
    async runMaintenance() {
      const r = z
        .object({ released_reservations: z.number(), pruned_buckets: z.number() })
        .parse(await rpc("run_maintenance", {}));
      return r;
    },
  };
}
