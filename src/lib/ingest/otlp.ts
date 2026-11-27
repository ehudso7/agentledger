import { normalizeProvider } from "./providers";

/**
 * Reads LLM-call spans out of an OTLP/HTTP JSON trace export
 * (ExportTraceServiceRequest). A span counts when it carries GenAI usage
 * attributes from the OpenTelemetry GenAI semantic conventions:
 *
 *   gen_ai.usage.input_tokens   (fallback gen_ai.usage.prompt_tokens)
 *   gen_ai.usage.output_tokens  (fallback gen_ai.usage.completion_tokens)
 *   gen_ai.response.model, else gen_ai.request.model
 *   gen_ai.provider.name, else gen_ai.system, else inferred from the model name
 *
 * Cache tokens, when the instrumentation reports them:
 *   gen_ai.usage.cache_read.input_tokens  / agentledger.usage.cached_input_tokens
 *   gen_ai.usage.cache_creation.input_tokens / agentledger.usage.cache_write_input_tokens
 *
 * AgentLedger treats input_tokens as the total prompt (cache reads and writes
 * included) and subtracts the cache counts to get uncached tokens. Put usage
 * attributes only on the span of the model call itself, not on parent spans
 * that sum their children, or the cost is counted twice.
 */

export interface ParsedSpan {
  trace_id: string;
  span_id: string;
  provider: string;
  model: string;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  status: "ok" | "error";
  duration_ms: number;
  occurred_at: string;
}

export interface OtlpParseResult {
  spans: ParsedSpan[];
  /** GenAI spans that could not be used (bad ids, missing model, bad timestamps). */
  rejected: number;
  /** Spans without GenAI usage, ignored. */
  ignored: number;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

type AttrValue = string | number | boolean | undefined;

function anyValue(v: unknown): AttrValue {
  if (!isObject(v)) return undefined;
  if (typeof v.stringValue === "string") return v.stringValue;
  if (typeof v.intValue === "string" || typeof v.intValue === "number") return Number(v.intValue);
  if (typeof v.doubleValue === "number") return v.doubleValue;
  if (typeof v.boolValue === "boolean") return v.boolValue;
  return undefined;
}

function attributes(list: unknown): Map<string, AttrValue> {
  const out = new Map<string, AttrValue>();
  for (const a of arr(list)) if (isObject(a) && typeof a.key === "string") out.set(a.key, anyValue(a.value));
  return out;
}

function count(...values: AttrValue[]): number | undefined {
  for (const v of values) {
    const num = typeof v === "string" ? Number(v) : v;
    if (typeof num === "number" && Number.isFinite(num) && num >= 0) return Math.floor(num);
  }
  return undefined;
}

function str(...values: AttrValue[]): string | undefined {
  for (const v of values) if (typeof v === "string" && v.trim()) return v.trim();
  return undefined;
}

function nanosToDate(v: unknown): bigint | undefined {
  if (typeof v === "string" && /^\d{1,20}$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return BigInt(Math.floor(v));
  return undefined;
}

const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;

export function parseOtlpTraces(body: unknown, maxSpans = 1000): OtlpParseResult {
  const result: OtlpParseResult = { spans: [], rejected: 0, ignored: 0 };
  if (!isObject(body)) return result;
  const seen = new Set<string>();

  for (const rs of arr(body.resourceSpans)) {
    if (!isObject(rs)) continue;
    const resourceAttrs = attributes(isObject(rs.resource) ? rs.resource.attributes : undefined);
    const scopes = [...arr(rs.scopeSpans), ...arr(rs.instrumentationLibrarySpans)];
    for (const ss of scopes) {
      if (!isObject(ss)) continue;
      for (const span of arr(ss.spans)) {
        if (!isObject(span)) continue;
        const attrs = attributes(span.attributes);
        const input = count(attrs.get("gen_ai.usage.input_tokens"), attrs.get("gen_ai.usage.prompt_tokens"));
        const output = count(attrs.get("gen_ai.usage.output_tokens"), attrs.get("gen_ai.usage.completion_tokens"));
        if (input === undefined && output === undefined) {
          result.ignored++;
          continue;
        }
        if (result.spans.length >= maxSpans) {
          result.rejected++;
          continue;
        }

        const traceId = typeof span.traceId === "string" ? span.traceId.toLowerCase() : "";
        const spanId = typeof span.spanId === "string" ? span.spanId.toLowerCase() : "";
        const model = str(attrs.get("gen_ai.response.model"), attrs.get("gen_ai.request.model"));
        const provider = model
          ? normalizeProvider(
              str(attrs.get("gen_ai.provider.name"), attrs.get("gen_ai.system"), resourceAttrs.get("gen_ai.provider.name"), resourceAttrs.get("gen_ai.system")),
              model,
            )
          : undefined;
        const start = nanosToDate(span.startTimeUnixNano);
        const end = nanosToDate(span.endTimeUnixNano);
        const key = `${traceId}:${spanId}`;
        if (!HEX32.test(traceId) || !HEX16.test(spanId) || !model || !provider || start === undefined || seen.has(key)) {
          result.rejected++;
          continue;
        }
        seen.add(key);

        const cacheRead = count(attrs.get("gen_ai.usage.cache_read.input_tokens"), attrs.get("agentledger.usage.cached_input_tokens")) ?? 0;
        const cacheWrite = count(attrs.get("gen_ai.usage.cache_creation.input_tokens"), attrs.get("agentledger.usage.cache_write_input_tokens")) ?? 0;
        const totalInput = input ?? 0;
        const startMs = Number(start / 1_000_000n);
        const durationMs = end !== undefined && end >= start ? Number((end - start) / 1_000_000n) : 0;
        const statusCode = isObject(span.status) ? span.status.code : undefined;

        result.spans.push({
          trace_id: traceId,
          span_id: spanId,
          provider,
          model,
          input_tokens: Math.max(totalInput - cacheRead - cacheWrite, 0),
          cached_input_tokens: Math.min(cacheRead, totalInput),
          cache_write_tokens: Math.min(cacheWrite, Math.max(totalInput - cacheRead, 0)),
          cache_write_1h_tokens: 0,
          output_tokens: output ?? 0,
          status: statusCode === 2 || statusCode === "STATUS_CODE_ERROR" ? "error" : "ok",
          duration_ms: durationMs,
          occurred_at: new Date(startMs).toISOString(),
        });
      }
    }
  }
  return result;
}
