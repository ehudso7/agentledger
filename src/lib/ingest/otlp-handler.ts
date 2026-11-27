import { hashSecret, isWellFormedAgentKey } from "@/lib/api-keys";
import type { Logger } from "@/lib/logger";
import { parseOtlpTraces } from "./otlp";
import { AGENT_KEY_HEADER } from "./proxy-handler";
import type { LedgerStore } from "./store";

export interface OtlpConfig {
  maxBodyBytes: number;
  rateLimitPerMinute: number;
}

export interface OtlpDeps {
  store: LedgerStore;
  config: OtlpConfig;
  logger: Logger;
  defer: (task: () => Promise<void>) => void;
  onAlertsMayBeQueued?: () => Promise<void>;
}

/** OTLP error body: google.rpc.Status in JSON form. */
function status(code: number, message: string, httpStatus: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ code, message }), {
    status: httpStatus,
    headers: { "content-type": "application/json", ...headers },
  });
}

async function readBody(req: Request, max: number): Promise<Uint8Array | "too_large" | "bad_encoding"> {
  const encoding = (req.headers.get("content-encoding") ?? "identity").toLowerCase();
  if (!req.body) return new Uint8Array(0);
  let source: ReadableStream<Uint8Array> = req.body;
  if (encoding === "gzip") source = req.body.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  else if (encoding !== "identity") return "bad_encoding";

  // The limit applies after decompression, so a small gzip bomb cannot exhaust memory.
  const reader = source.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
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
  } catch {
    return "bad_encoding";
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/**
 * OTLP/HTTP trace receiver (JSON encoding). Exporters should send to
 * <app>/api/v1/otlp/v1/traces with header x-agentledger-key. Spans are
 * idempotent on (trace id, span id), so exporter retries never double count.
 */
export async function handleOtlpRequest(req: Request, deps: OtlpDeps): Promise<Response> {
  const requestId = crypto.randomUUID();
  const log = deps.logger.child({ request_id: requestId, route: "otlp" });

  if (req.method !== "POST") return status(12, "Use POST.", 405, { allow: "POST" });
  const contentType = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return status(
      3,
      "AgentLedger accepts OTLP/HTTP with JSON encoding (Content-Type: application/json). Set OTEL_EXPORTER_OTLP_PROTOCOL=http/json, or run an OpenTelemetry Collector with the otlphttp exporter set to encoding: json.",
      415,
    );
  }
  const key = req.headers.get(AGENT_KEY_HEADER);
  if (!isWellFormedAgentKey(key)) return status(16, "Missing or invalid x-agentledger-key header.", 401);

  const raw = await readBody(req, deps.config.maxBodyBytes);
  if (raw === "too_large") return status(8, "Export is too large; send smaller batches.", 413);
  if (raw === "bad_encoding") return status(3, "Unsupported or corrupt Content-Encoding (use gzip or none).", 400);

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return status(3, "Body is not valid JSON.", 400);
  }

  const parsed = parseOtlpTraces(json);
  if (parsed.spans.length === 0) {
    return Response.json({ partialSuccess: parsed.rejected ? { rejectedSpans: String(parsed.rejected), errorMessage: "No usable GenAI spans." } : {} });
  }

  let result;
  try {
    result = await deps.store.ingestOtlp({ key_hash: hashSecret(key), rate_limit_per_minute: deps.config.rateLimitPerMinute, spans: parsed.spans });
  } catch (err) {
    log.error("otlp_ingest_failed", { err, spans: parsed.spans.length });
    // Retryable for exporters.
    return status(14, "Temporarily unavailable.", 503, { "retry-after": "5" });
  }

  if (!result.ok) {
    log.info("otlp_denied", { reason: result.error });
    switch (result.error) {
      case "invalid_key":
        return status(16, "Invalid or revoked AgentLedger key.", 401);
      case "subscription_inactive":
        return status(7, "This AgentLedger organization has no active subscription.", 403);
      case "rate_limited":
        return status(8, "Rate limited.", 429, { "retry-after": "60" });
      default:
        return status(3, "Invalid export.", 400);
    }
  }

  const rejected = parsed.rejected + result.rejected;
  log.info("otlp_ingested", { accepted: result.accepted, duplicates: result.duplicates, rejected, unpriced: result.unpriced, ignored: parsed.ignored });
  if (result.accepted > 0 && deps.onAlertsMayBeQueued) deps.defer(deps.onAlertsMayBeQueued);

  const messages: string[] = [];
  if (rejected) messages.push(`${rejected} GenAI span(s) rejected (missing model or ids, bad timestamp, or older than 35 days).`);
  if (result.unpriced) messages.push(`${result.unpriced} span(s) stored without a cost: no price for their model.`);
  return Response.json({ partialSuccess: rejected || result.unpriced ? { rejectedSpans: String(rejected), errorMessage: messages.join(" ") } : {} });
}
