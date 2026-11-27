import { hashSecret, isWellFormedAgentKey } from "@/lib/api-keys";
import type { Logger } from "@/lib/logger";
import { estimateRequest } from "./estimate";
import { DROPPED_RESPONSE_HEADERS, FORWARDED_REQUEST_HEADERS, getProvider, type EndpointKind } from "./providers";
import { SseJsonParser } from "./sse";
import type { CapInfo, DenyReason, LedgerStore, ProxySettleInput } from "./store";
import { StreamUsageAccumulator, usageFromResponseBody, type NormalizedUsage } from "./usage";

export interface ProxyConfig {
  defaultMaxOutputTokens: number;
  maxBodyBytes: number;
  upstreamTimeoutMs: number;
  reservationTtlSeconds: number;
  rateLimitPerMinute: number;
}

export interface ProxyDeps {
  store: LedgerStore;
  fetch: typeof fetch;
  config: ProxyConfig;
  logger: Logger;
  /** Runs work after the response is sent (Next.js `after`). Tests run it inline. */
  defer: (task: () => Promise<void>) => void;
  /** Called when spend may have queued an alert, so delivery can start promptly. */
  onAlertsMayBeQueued?: () => Promise<void>;
  /** Overrides upstream base URLs (tests only). */
  baseUrlOverride?: (provider: string) => string | undefined;
}

export const AGENT_KEY_HEADER = "x-agentledger-key";

/** Error body readable by both the OpenAI and Anthropic SDKs (`error.message`, `error.type`). */
export function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
  extra: { headers?: Record<string, string>; details?: Record<string, unknown> } = {},
): Response {
  const body = {
    type: "error",
    error: { type: code, code, message },
    agentledger: { request_id: requestId, ...extra.details },
  };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-agentledger-request-id": requestId, ...extra.headers },
  });
}

function formatUsd(v: number): string {
  return `$${v.toFixed(v < 1 ? 4 : 2)}`;
}

function denyResponse(reason: DenyReason | "unknown_reservation", requestId: string, cap?: CapInfo, model?: string): Response {
  switch (reason) {
    case "invalid_key":
      return errorResponse(401, "invalid_agentledger_key", "The AgentLedger key is missing, revoked, or its agent is archived.", requestId);
    case "subscription_inactive":
      return errorResponse(402, "subscription_inactive", "This AgentLedger organization has no active subscription.", requestId);
    case "rate_limited":
      return errorResponse(429, "rate_limited", "Too many requests for this agent. Retry after a minute.", requestId, {
        headers: { "retry-after": "60" },
      });
    case "model_not_priced":
      return errorResponse(
        422,
        "model_not_priced",
        `AgentLedger has no price for model "${model ?? ""}", so it cannot enforce caps on it. Add a price in the model_prices table or use a priced model.`,
        requestId,
      );
    case "cap_exceeded": {
      const scope = cap?.scope === "org" ? "organization" : "agent";
      const period = cap?.period === "day" ? "daily" : "monthly";
      const message = cap
        ? `AgentLedger ${period} ${scope} spend cap of ${formatUsd(cap.limit_usd)} reached (spent ${formatUsd(cap.spent_usd)}, in flight ${formatUsd(cap.reserved_usd)}, this request up to ${formatUsd(cap.estimate_usd)}). Resets at ${cap.resets_at}.`
        : "AgentLedger spend cap reached.";
      return errorResponse(429, "cap_exceeded", message, requestId, {
        // Tell the OpenAI/Anthropic SDKs not to auto-retry: the cap will not lift in seconds.
        headers: { "x-should-retry": "false", ...(cap ? { "x-agentledger-cap-resets-at": cap.resets_at } : {}) },
        details: cap ? { cap } : {},
      });
    }
    case "invalid_request":
    case "unknown_reservation":
      return errorResponse(400, "invalid_request", "The request could not be accounted for.", requestId);
  }
}

async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | "too_large"> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return "too_large";
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function upstreamHeaders(req: Request): Headers {
  const h = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const v = req.headers.get(name);
    if (v) h.set(name, v);
  }
  h.set("content-type", "application/json");
  return h;
}

function responseHeaders(upstream: Response, requestId: string): Headers {
  const h = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!DROPPED_RESPONSE_HEADERS.has(key.toLowerCase())) h.set(key, value);
  });
  h.set("x-agentledger-request-id", requestId);
  return h;
}

function usageFields(u: NormalizedUsage | null) {
  return {
    input_tokens: u?.inputTokens ?? 0,
    cached_input_tokens: u?.cachedInputTokens ?? 0,
    cache_write_tokens: u?.cacheWriteTokens ?? 0,
    cache_write_1h_tokens: u?.cacheWrite1hTokens ?? 0,
    output_tokens: u?.outputTokens ?? 0,
  };
}

/**
 * Proxies one model call: authenticate the agent key, reserve the estimated
 * cost against every cap (refusing with 429 if any would be exceeded),
 * forward to the provider, then settle the real cost from the response's
 * usage. Streams are passed through byte-for-byte while usage is read.
 *
 * Fails closed: if the ledger is unreachable the request is refused (503),
 * because forwarding it would make the caps meaningless.
 */
export async function handleProxyRequest(req: Request, providerId: string, path: string[], deps: ProxyDeps): Promise<Response> {
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const log = deps.logger.child({ request_id: requestId, route: "proxy", provider: providerId });

  const provider = getProvider(providerId);
  const endpointPath = path.join("/");
  const kind: EndpointKind | undefined = provider?.endpoints[endpointPath];
  if (!provider || !kind) {
    return errorResponse(404, "unsupported_endpoint", `AgentLedger does not proxy ${providerId}/${endpointPath}.`, requestId);
  }
  if (req.method !== "POST") return errorResponse(405, "method_not_allowed", "Use POST.", requestId, { headers: { allow: "POST" } });

  const agentKey = req.headers.get(AGENT_KEY_HEADER);
  if (!isWellFormedAgentKey(agentKey)) return denyResponse("invalid_key", requestId);

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > deps.config.maxBodyBytes) return errorResponse(413, "payload_too_large", "Request body is too large.", requestId);
  const raw = await readLimited(req.body, deps.config.maxBodyBytes);
  if (raw === "too_large") return errorResponse(413, "payload_too_large", "Request body is too large.", requestId);

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return errorResponse(400, "invalid_json", "Request body must be a JSON object.", requestId);
  }
  const model = body.model;
  if (typeof model !== "string" || model.length === 0 || model.length > 120) {
    return errorResponse(400, "invalid_model", "Request must name a model.", requestId);
  }
  const streaming = body.stream === true;

  // Chat Completions streams only report usage when asked to.
  let forwardBody: Uint8Array | string = raw;
  if (streaming && kind === "openai_chat") {
    const streamOptions = typeof body.stream_options === "object" && body.stream_options !== null ? body.stream_options : {};
    forwardBody = JSON.stringify({ ...body, stream_options: { ...streamOptions, include_usage: true } });
  }

  const estimate = estimateRequest(kind, body, raw.byteLength, deps.config.defaultMaxOutputTokens);
  let begin;
  try {
    begin = await deps.store.proxyBegin({
      key_hash: hashSecret(agentKey),
      provider: provider.id,
      model,
      est_prompt_tokens: estimate.promptTokens,
      est_output_tokens: estimate.outputTokens,
      rate_limit_per_minute: deps.config.rateLimitPerMinute,
      reservation_ttl_seconds: deps.config.reservationTtlSeconds,
    });
  } catch (err) {
    log.error("ledger_unavailable", { err });
    return errorResponse(503, "ledger_unavailable", "AgentLedger could not check spend caps, so the request was not sent.", requestId, {
      headers: { "retry-after": "5" },
    });
  }
  if (!begin.ok) {
    log.info("proxy_denied", { reason: begin.error, model });
    if (begin.error === "cap_exceeded" && deps.onAlertsMayBeQueued) deps.defer(deps.onAlertsMayBeQueued);
    return denyResponse(begin.error, requestId, begin.cap, model);
  }

  const reservationId = begin.reservation_id;
  const logCtx = log.child({ reservation_id: reservationId, agent_id: begin.agent_id, org_id: begin.org_id, model });
  let settled = false;
  const settle = async (input: Omit<ProxySettleInput, "reservation_id" | "duration_ms">) => {
    if (settled) return;
    settled = true;
    const payload: ProxySettleInput = { ...input, reservation_id: reservationId, duration_ms: Date.now() - startedAt };
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await deps.store.proxySettle(payload);
        if (r.ok) {
          logCtx.info("proxy_settled", { charge: input.charge, cost_usd: r.cost_usd, http_status: input.http_status, duration_ms: payload.duration_ms });
          if ((r.alerts_queued ?? 0) > 0 && deps.onAlertsMayBeQueued) await deps.onAlertsMayBeQueued();
        } else {
          logCtx.error("settle_rejected", { error: r.error });
        }
        return;
      } catch (err) {
        if (attempt === 3) {
          // The reservation stays held until maintenance releases it; the spend is then missing. Alert on this log line.
          logCtx.error("settle_failed", { err, attempt });
          return;
        }
        await new Promise((r) => setTimeout(r, 100 * attempt));
      }
    }
  };

  const baseUrl = deps.baseUrlOverride?.(provider.id) ?? provider.baseUrl;
  let upstream: Response;
  try {
    upstream = await deps.fetch(`${baseUrl}/${endpointPath}`, {
      method: "POST",
      headers: upstreamHeaders(req),
      body: forwardBody as BodyInit,
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(deps.config.upstreamTimeoutMs)]),
      redirect: "error",
    });
  } catch (err) {
    // If the client hung up the provider may still have done (and billed) the work.
    const clientGone = req.signal.aborted;
    await settle({ charge: clientGone ? "estimate" : "none", status: "error", ...usageFields(null) });
    logCtx.warn("upstream_unreachable", { err, client_aborted: clientGone });
    return errorResponse(502, "upstream_unreachable", `Could not reach ${provider.id}.`, requestId);
  }

  const headers = responseHeaders(upstream, requestId);
  const contentType = upstream.headers.get("content-type") ?? "";

  if (!upstream.ok) {
    // Providers do not bill rejected requests; pass the provider's error through unchanged.
    const text = await upstream.text().catch(() => "");
    await settle({ charge: "none", status: "error", http_status: upstream.status, ...usageFields(null) });
    return new Response(text, { status: upstream.status, headers });
  }

  if (!contentType.includes("text/event-stream") || !upstream.body) {
    const text = await upstream.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const { usage, model: reportedModel } = usageFromResponseBody(kind, parsed);
    await settle({
      charge: usage ? "actual" : "estimate",
      model: reportedModel ?? model,
      status: "ok",
      http_status: upstream.status,
      ...usageFields(usage),
    });
    return new Response(text, { status: upstream.status, headers });
  }

  // Streaming: forward chunks as they arrive, read usage on the side, settle when the stream ends.
  const accumulator = new StreamUsageAccumulator(kind);
  const parser = new SseJsonParser((event) => accumulator.push(event));
  const decoder = new TextDecoder();
  const reader = upstream.body.getReader();
  const finish = async (clientAborted: boolean) => {
    parser.end();
    const usage = accumulator.result();
    // Without a final usage figure (client left early, provider omitted it) charge the reserved estimate.
    const charge = accumulator.complete && !clientAborted ? "actual" : "estimate";
    await settle({ charge, model: accumulator.model ?? model, status: "ok", http_status: upstream.status, ...usageFields(charge === "actual" ? usage : null) });
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          // Settle before closing so the serverless function is still running; the client already has every byte.
          await finish(false);
          controller.close();
          return;
        }
        parser.push(decoder.decode(value, { stream: true }));
        controller.enqueue(value);
      } catch (err) {
        logCtx.warn("upstream_stream_error", { err });
        controller.error(err);
        await finish(true);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
      await finish(true);
    },
  });

  return new Response(stream, { status: upstream.status, headers });
}
