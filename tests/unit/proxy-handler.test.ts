import { describe, expect, it, vi } from "vitest";
import { generateAgentKey } from "@/lib/api-keys";
import { createLogger } from "@/lib/logger";
import { handleProxyRequest, type ProxyDeps } from "@/lib/ingest/proxy-handler";
import type { LedgerStore, ProxyBeginInput, ProxySettleInput } from "@/lib/ingest/store";

const KEY = generateAgentKey().key;
const silent = createLogger({}, () => undefined);

function makeStore(begin: Awaited<ReturnType<LedgerStore["proxyBegin"]>> | Error = { ok: true, reservation_id: "r1", org_id: "o1", agent_id: "a1", estimate_usd: 0.5 }) {
  const begins: ProxyBeginInput[] = [];
  const settles: ProxySettleInput[] = [];
  const store: LedgerStore = {
    proxyBegin: vi.fn(async (input) => {
      begins.push(input);
      if (begin instanceof Error) throw begin;
      return begin;
    }),
    proxySettle: vi.fn(async (input) => {
      settles.push(input);
      return { ok: true as const, cost_usd: 0.01, charged: input.charge, alerts_queued: 0 };
    }),
    ingestOtlp: vi.fn(),
  };
  return { store, begins, settles };
}

function deps(store: LedgerStore, upstream: typeof fetch): ProxyDeps {
  return {
    store,
    fetch: upstream,
    logger: silent,
    defer: (t) => void t(),
    config: { defaultMaxOutputTokens: 4096, maxBodyBytes: 1024 * 1024, upstreamTimeoutMs: 5000, reservationTtlSeconds: 900, rateLimitPerMinute: 600 },
  };
}

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://ledger.test/api/v1/proxy/openai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer sk-provider", "x-agentledger-key": KEY, cookie: "sb=secret", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function sseResponse(events: string[]) {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const e of events) c.enqueue(enc.encode(e));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "content-encoding": "gzip" } });
}

describe("handleProxyRequest", () => {
  it("reserves, forwards with only allowed headers, and settles actual usage", async () => {
    const { store, begins, settles } = makeStore();
    const upstream = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      expect(String(url)).toBe("https://api.openai.com/v1/chat/completions");
      expect(h.get("authorization")).toBe("Bearer sk-provider");
      expect(h.get("x-agentledger-key")).toBeNull();
      expect(h.get("cookie")).toBeNull();
      return Response.json({ model: "gpt-6.2-sol-2026-03-05", usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }, { headers: { "set-cookie": "x=1", "x-request-id": "up-1" } });
    }) as unknown as typeof fetch;

    const res = await handleProxyRequest(request({ model: "gpt-6.2-sol", max_completion_tokens: 50, messages: [] }), "openai", ["v1", "chat", "completions"], deps(store, upstream));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("up-1");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-agentledger-request-id")).toBeTruthy();
    expect(begins[0]).toMatchObject({ provider: "openai", model: "gpt-6.2-sol", est_output_tokens: 50 });
    expect(begins[0]!.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(settles).toHaveLength(1);
    expect(settles[0]).toMatchObject({ reservation_id: "r1", charge: "actual", model: "gpt-6.2-sol-2026-03-05", input_tokens: 100, output_tokens: 20 });
  });

  it("refuses with 429 and tells SDKs not to retry when a cap is exceeded", async () => {
    const { store } = makeStore({
      ok: false,
      error: "cap_exceeded",
      cap: { cap_id: "c", scope: "agent", period: "day", limit_usd: 10, spent_usd: 9.99, reserved_usd: 0, estimate_usd: 0.05, resets_at: "2026-11-28T00:00:00+00:00" },
    });
    const upstream = vi.fn() as unknown as typeof fetch;
    const res = await handleProxyRequest(request({ model: "gpt-6.2-sol" }), "openai", ["v1", "chat", "completions"], deps(store, upstream));
    expect(res.status).toBe(429);
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect(res.headers.get("x-agentledger-cap-resets-at")).toBe("2026-11-28T00:00:00+00:00");
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("cap_exceeded");
    expect(body.error.message).toMatch(/daily agent spend cap of \$10\.00/);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("fails closed when the ledger is down", async () => {
    const { store } = makeStore(new Error("db down"));
    const upstream = vi.fn() as unknown as typeof fetch;
    const res = await handleProxyRequest(request({ model: "gpt-6.2-sol" }), "openai", ["v1", "chat", "completions"], deps(store, upstream));
    expect(res.status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("maps other denials", async () => {
    for (const [error, status] of [
      ["invalid_key", 401],
      ["subscription_inactive", 402],
      ["rate_limited", 429],
      ["model_not_priced", 422],
    ] as const) {
      const { store } = makeStore({ ok: false, error });
      const res = await handleProxyRequest(request({ model: "x" }), "openai", ["v1", "chat", "completions"], deps(store, vi.fn() as unknown as typeof fetch));
      expect(res.status).toBe(status);
    }
  });

  it("validates before touching the ledger", async () => {
    const { store } = makeStore();
    const d = deps(store, vi.fn() as unknown as typeof fetch);
    expect((await handleProxyRequest(request({ model: "x" }), "openai", ["v1", "embeddings"], d)).status).toBe(404);
    expect((await handleProxyRequest(request({ model: "x" }), "mistral", ["v1", "chat"], d)).status).toBe(404);
    expect((await handleProxyRequest(request({ model: "x" }, { "x-agentledger-key": "nope" }), "openai", ["v1", "chat", "completions"], d)).status).toBe(401);
    expect((await handleProxyRequest(request("not json"), "openai", ["v1", "chat", "completions"], d)).status).toBe(400);
    expect((await handleProxyRequest(request({ messages: [] }), "openai", ["v1", "chat", "completions"], d)).status).toBe(400);
    const big = { ...d, config: { ...d.config, maxBodyBytes: 10 } };
    expect((await handleProxyRequest(request({ model: "gpt-6.2-sol", pad: "x".repeat(100) }), "openai", ["v1", "chat", "completions"], big)).status).toBe(413);
    expect(store.proxyBegin).not.toHaveBeenCalled();
  });

  it("passes provider errors through and charges nothing", async () => {
    const { store, settles } = makeStore();
    const upstream = vi.fn(async () => Response.json({ error: { message: "bad key" } }, { status: 401 })) as unknown as typeof fetch;
    const res = await handleProxyRequest(request({ model: "gpt-6.2-sol" }), "openai", ["v1", "chat", "completions"], deps(store, upstream));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { message: "bad key" } });
    expect(settles[0]).toMatchObject({ charge: "none", status: "error", http_status: 401 });
  });

  it("charges nothing when the provider is unreachable", async () => {
    const { store, settles } = makeStore();
    const upstream = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const res = await handleProxyRequest(request({ model: "gpt-6.2-sol" }), "openai", ["v1", "chat", "completions"], deps(store, upstream));
    expect(res.status).toBe(502);
    expect(settles[0]).toMatchObject({ charge: "none" });
  });

  it("asks for stream usage, passes the stream through untouched, and settles at the end", async () => {
    const { store, settles } = makeStore();
    const events = [
      'data: {"model":"gpt-6.2-sol","choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"model":"gpt-6.2-sol","choices":[{"delta":{"content":"lo"}}]}\n\ndata: {"model":"gpt-6.2-sol","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n',
      "data: [DONE]\n\n",
    ];
    let forwarded: Record<string, unknown> = {};
    const upstream = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      forwarded = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse(events);
    }) as unknown as typeof fetch;
    const res = await handleProxyRequest(request({ model: "gpt-6.2-sol", stream: true, stream_options: { include_usage: false } }), "openai", ["v1", "chat", "completions"], deps(store, upstream));
    expect(forwarded.stream_options).toEqual({ include_usage: true });
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.text()).toBe(events.join(""));
    expect(settles[0]).toMatchObject({ charge: "actual", input_tokens: 7, output_tokens: 2 });
  });

  it("charges the reserved estimate when a stream ends without usage", async () => {
    const { store, settles } = makeStore();
    const upstream = vi.fn(async () => sseResponse(['data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n'])) as unknown as typeof fetch;
    const req = new Request("https://ledger.test/api/v1/proxy/anthropic/v1/messages", {
      method: "POST",
      headers: { "x-agentledger-key": KEY, "x-api-key": "sk-ant", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 64, stream: true, messages: [] }),
    });
    const res = await handleProxyRequest(req, "anthropic", ["v1", "messages"], deps(store, upstream));
    await res.text();
    expect(settles[0]).toMatchObject({ charge: "estimate" });
  });

  it("charges the estimate when the client disconnects mid-stream", async () => {
    const { store, settles } = makeStore();
    const never = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
      },
    });
    const upstream = vi.fn(async () => new Response(never, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const res = await handleProxyRequest(request({ model: "gpt-6.2-sol", stream: true }), "openai", ["v1", "chat", "completions"], deps(store, upstream));
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(settles[0]).toMatchObject({ charge: "estimate" });
  });
});
