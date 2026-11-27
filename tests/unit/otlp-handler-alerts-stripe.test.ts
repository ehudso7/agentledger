import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { deliverPendingAlerts } from "@/lib/alerts";
import { generateAgentKey } from "@/lib/api-keys";
import { handleOtlpRequest } from "@/lib/ingest/otlp-handler";
import type { AlertStore, ClaimedAlert, LedgerStore } from "@/lib/ingest/store";
import { createLogger } from "@/lib/logger";
import { payloadFromEvent } from "@/lib/stripe";

const silent = createLogger({}, () => undefined);
const KEY = generateAgentKey().key;

const exportBody = {
  resourceSpans: [
    {
      scopeSpans: [
        {
          spans: [
            {
              traceId: "0af7651916cd43dd8448eb211c80319c",
              spanId: "b7ad6b7169203331",
              startTimeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
              attributes: [
                { key: "gen_ai.request.model", value: { stringValue: "gpt-6.2-sol" } },
                { key: "gen_ai.usage.input_tokens", value: { intValue: "10" } },
                { key: "gen_ai.usage.output_tokens", value: { intValue: "5" } },
              ],
            },
          ],
        },
      ],
    },
  ],
};

function otlpDeps(result: Awaited<ReturnType<LedgerStore["ingestOtlp"]>>) {
  const store: LedgerStore = { proxyBegin: vi.fn(), proxySettle: vi.fn(), ingestOtlp: vi.fn(async () => result) };
  return { store, logger: silent, defer: (t: () => Promise<void>) => void t(), config: { maxBodyBytes: 1_000_000, rateLimitPerMinute: 100 } };
}

describe("handleOtlpRequest", () => {
  it("rejects protobuf with guidance", async () => {
    const res = await handleOtlpRequest(new Request("https://x/v1/traces", { method: "POST", headers: { "content-type": "application/x-protobuf", "x-agentledger-key": KEY }, body: "x" }), otlpDeps({ ok: true, accepted: 0, duplicates: 0, rejected: 0, unpriced: 0 }));
    expect(res.status).toBe(415);
    expect(((await res.json()) as { message: string }).message).toMatch(/http\/json/);
  });

  it("accepts gzip JSON and reports partial success", async () => {
    const d = otlpDeps({ ok: true, accepted: 1, duplicates: 0, rejected: 0, unpriced: 1 });
    const gz = new Blob([JSON.stringify(exportBody)]).stream().pipeThrough(new CompressionStream("gzip"));
    const res = await handleOtlpRequest(
      new Request("https://x/v1/traces", { method: "POST", headers: { "content-type": "application/json", "content-encoding": "gzip", "x-agentledger-key": KEY }, body: gz, duplex: "half" } as RequestInit),
      d,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { partialSuccess: { errorMessage?: string } };
    expect(body.partialSuccess.errorMessage).toMatch(/without a cost/);
    expect(d.store.ingestOtlp).toHaveBeenCalledWith(expect.objectContaining({ spans: [expect.objectContaining({ provider: "openai", model: "gpt-6.2-sol" })] }));
  });

  it("enforces the decompressed size limit", async () => {
    const d = { ...otlpDeps({ ok: true, accepted: 0, duplicates: 0, rejected: 0, unpriced: 0 }), config: { maxBodyBytes: 100, rateLimitPerMinute: 1 } };
    const gz = new Blob(["{" + " ".repeat(10_000) + "}"]).stream().pipeThrough(new CompressionStream("gzip"));
    const res = await handleOtlpRequest(
      new Request("https://x/v1/traces", { method: "POST", headers: { "content-type": "application/json", "content-encoding": "gzip", "x-agentledger-key": KEY }, body: gz, duplex: "half" } as RequestInit),
      d,
    );
    expect(res.status).toBe(413);
  });

  it("maps denials to OTLP status codes", async () => {
    const res = await handleOtlpRequest(
      new Request("https://x/v1/traces", { method: "POST", headers: { "content-type": "application/json", "x-agentledger-key": KEY }, body: JSON.stringify(exportBody) }),
      otlpDeps({ ok: false, error: "rate_limited" }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });
});

describe("deliverPendingAlerts", () => {
  const alert: ClaimedAlert = {
    id: "al1",
    org_id: "o1",
    org_name: "Acme <script>",
    kind: "cap_reached",
    attempts: 1,
    channels_sent: [],
    slack_webhook_url: "https://hooks.slack.com/services/T/B/x",
    alert_emails: ["ops@example.com"],
    payload: { scope: "org", period: "month", limit_usd: 100, spent_usd: 100, resets_at: "2026-12-01T00:00:00Z" },
  };

  function store(alerts: ClaimedAlert[]) {
    const completions: Parameters<AlertStore["completeAlert"]>[0][] = [];
    const s: AlertStore = { claimAlerts: vi.fn(async () => alerts), completeAlert: vi.fn(async (c) => void completions.push(c)) };
    return { s, completions };
  }

  it("sends to Slack and email and marks done", async () => {
    const { s, completions } = store([alert]);
    const calls: { url: string; body: string; headers: Headers }[] = [];
    const f = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body), headers: new Headers(init?.headers) });
      return new Response("ok");
    }) as unknown as typeof fetch;
    const r = await deliverPendingAlerts({ store: s, fetch: f, logger: silent, appUrl: "https://app", resendApiKey: "re_x", fromEmail: "alerts@app" });
    expect(r).toEqual({ delivered: 1, failed: 0 });
    expect(calls.map((c) => c.url)).toEqual(["https://hooks.slack.com/services/T/B/x", "https://api.resend.com/emails"]);
    expect(calls[0]!.body).toContain("Acme &lt;script&gt;");
    expect(calls[1]!.headers.get("idempotency-key")).toBe("agentledger-alert-al1");
    expect(completions[0]).toEqual({ id: "al1", channels_sent: ["slack", "email"], done: true, error: undefined });
  });

  it("records partial success so a retry does not resend Slack", async () => {
    const { s, completions } = store([alert]);
    const f = vi.fn(async (url: string | URL | Request) => (String(url).includes("resend") ? new Response("no", { status: 500 }) : new Response("ok"))) as unknown as typeof fetch;
    await deliverPendingAlerts({ store: s, fetch: f, logger: silent, appUrl: "https://app", resendApiKey: "re_x", fromEmail: "alerts@app" });
    expect(completions[0]).toMatchObject({ channels_sent: ["slack"], done: false });

    const retry = store([{ ...alert, channels_sent: ["slack"] }]);
    const f2 = vi.fn(async () => new Response("ok")) as unknown as typeof fetch;
    await deliverPendingAlerts({ store: retry.s, fetch: f2, logger: silent, appUrl: "https://app", resendApiKey: "re_x", fromEmail: "alerts@app" });
    expect(f2).toHaveBeenCalledTimes(1);
    expect(retry.completions[0]).toMatchObject({ channels_sent: ["slack", "email"], done: true });
  });

  it("skips when nothing is configured", async () => {
    const { s, completions } = store([{ ...alert, slack_webhook_url: null, alert_emails: [] }]);
    await deliverPendingAlerts({ store: s, fetch: vi.fn() as unknown as typeof fetch, logger: silent, appUrl: "https://app" });
    expect(completions[0]).toMatchObject({ channels_sent: [], done: true });
  });
});

describe("stripe webhook handling", () => {
  const stripe = new Stripe("sk_test_123");
  const secret = "whsec_test_secret";

  const subscription = {
    id: "sub_1",
    object: "subscription",
    customer: "cus_1",
    status: "active",
    cancel_at_period_end: false,
    metadata: { org_id: "11111111-1111-1111-1111-111111111111" },
    items: { data: [{ price: { id: "price_149" }, current_period_end: 1767225600 }] },
  };

  it("verifies signatures over the raw body", () => {
    const payload = JSON.stringify({ id: "evt_1", object: "event", type: "customer.subscription.updated", created: 1, data: { object: subscription } });
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
    expect(stripe.webhooks.constructEvent(payload, header, secret).id).toBe("evt_1");
    expect(() => stripe.webhooks.constructEvent(payload + " ", header, secret)).toThrow();
    expect(() => stripe.webhooks.constructEvent(payload, header, "whsec_other")).toThrow();
  });

  it("maps subscription events", async () => {
    const event = { id: "evt_2", type: "customer.subscription.deleted", created: 5, data: { object: subscription } } as unknown as Stripe.Event;
    expect(await payloadFromEvent(event, vi.fn())).toEqual({
      event_id: "evt_2",
      event_type: "customer.subscription.deleted",
      event_created: 5,
      org_id: "11111111-1111-1111-1111-111111111111",
      customer_id: "cus_1",
      subscription_id: "sub_1",
      status: "canceled",
      price_id: "price_149",
      current_period_end: 1767225600,
      cancel_at_period_end: false,
    });
  });

  it("looks up the subscription for completed checkouts and ignores other events", async () => {
    const retrieve = vi.fn(async () => ({ ...subscription, metadata: {} }) as unknown as Stripe.Subscription);
    const checkout = { id: "evt_3", type: "checkout.session.completed", created: 9, data: { object: { mode: "subscription", subscription: "sub_1", client_reference_id: "org-from-session", metadata: {} } } } as unknown as Stripe.Event;
    expect(await payloadFromEvent(checkout, retrieve)).toMatchObject({ org_id: "org-from-session", status: "active" });
    expect(retrieve).toHaveBeenCalledWith("sub_1");
    expect(await payloadFromEvent({ id: "e", type: "invoice.paid", created: 1, data: { object: {} } } as unknown as Stripe.Event, retrieve)).toBeNull();
  });
});
