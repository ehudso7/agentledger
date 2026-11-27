import { describe, expect, it } from "vitest";
import { estimateRequest } from "@/lib/ingest/estimate";
import { parseOtlpTraces } from "@/lib/ingest/otlp";
import { inferProviderFromModel, normalizeProvider } from "@/lib/ingest/providers";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const attr = (key: string, value: Record<string, unknown>) => ({ key, value });

function span(overrides: Record<string, unknown> = {}, attrs: unknown[] = []) {
  return {
    traceId: TRACE,
    spanId: "b7ad6b7169203331",
    name: "chat",
    startTimeUnixNano: "1764201600000000000",
    endTimeUnixNano: "1764201601500000000",
    attributes: [
      attr("gen_ai.provider.name", { stringValue: "anthropic" }),
      attr("gen_ai.request.model", { stringValue: "claude-sonnet-5-5" }),
      attr("gen_ai.usage.input_tokens", { intValue: "1500" }),
      attr("gen_ai.usage.output_tokens", { intValue: 200 }),
      ...attrs,
    ],
    ...overrides,
  };
}

const body = (...spans: unknown[]) => ({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ spans }] }] });

describe("parseOtlpTraces", () => {
  it("extracts a GenAI span", () => {
    const r = parseOtlpTraces(body(span()));
    expect(r.rejected).toBe(0);
    expect(r.spans).toEqual([
      {
        trace_id: TRACE,
        span_id: "b7ad6b7169203331",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        input_tokens: 1500,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        cache_write_1h_tokens: 0,
        output_tokens: 200,
        status: "ok",
        duration_ms: 1500,
        occurred_at: "2025-11-27T00:00:00.000Z",
      },
    ]);
  });

  it("prefers the response model and subtracts cache tokens from input", () => {
    const r = parseOtlpTraces(
      body(span({}, [attr("gen_ai.response.model", { stringValue: "claude-sonnet-5-5" }), attr("gen_ai.usage.cache_read.input_tokens", { intValue: "1000" }), attr("gen_ai.usage.cache_creation.input_tokens", { intValue: "100" })])),
    );
    expect(r.spans[0]).toMatchObject({ input_tokens: 400, cached_input_tokens: 1000, cache_write_tokens: 100 });
  });

  it("ignores spans without usage and rejects bad or duplicate ones", () => {
    const noUsage = { traceId: TRACE, spanId: "1111111111111111", startTimeUnixNano: "1", attributes: [] };
    const badId = span({ spanId: "nothex" });
    const r = parseOtlpTraces(body(noUsage, span(), span(), badId));
    expect(r.ignored).toBe(1);
    expect(r.spans).toHaveLength(1);
    expect(r.rejected).toBe(2);
  });

  it("marks error status and infers provider from the model", () => {
    const s = {
      traceId: TRACE,
      spanId: "c7ad6b7169203331",
      startTimeUnixNano: "1764201600000000000",
      status: { code: 2 },
      attributes: [attr("gen_ai.request.model", { stringValue: "grok-4.7" }), attr("gen_ai.usage.output_tokens", { intValue: "9" })],
    };
    const r = parseOtlpTraces(body(s));
    expect(r.spans[0]).toMatchObject({ provider: "xai", status: "error", input_tokens: 0, output_tokens: 9, duration_ms: 0 });
  });

  it("caps the number of spans", () => {
    const spans = Array.from({ length: 5 }, (_, i) => span({ spanId: `${i}`.padStart(16, "a") }));
    const r = parseOtlpTraces(body(...spans), 3);
    expect(r.spans).toHaveLength(3);
    expect(r.rejected).toBe(2);
  });

  it("tolerates garbage", () => {
    expect(parseOtlpTraces(null)).toEqual({ spans: [], rejected: 0, ignored: 0 });
    expect(parseOtlpTraces({ resourceSpans: "x" })).toEqual({ spans: [], rejected: 0, ignored: 0 });
  });
});

describe("providers", () => {
  it("infers and normalises providers", () => {
    expect(inferProviderFromModel("claude-opus-5-5")).toBe("anthropic");
    expect(inferProviderFromModel("gpt-6.2-sol")).toBe("openai");
    expect(inferProviderFromModel("o4-mini")).toBe("openai");
    expect(inferProviderFromModel("llama-4")).toBeUndefined();
    expect(normalizeProvider("X.AI", "grok-4.7")).toBe("xai");
    // Resold models keep their cloud as provider so they are not priced at first-party rates.
    expect(normalizeProvider("aws.bedrock", "anthropic.claude-opus-5-5")).toBe("aws.bedrock");
  });
});

describe("estimateRequest", () => {
  it("uses max tokens fields per endpoint and multiplies by n", () => {
    expect(estimateRequest("anthropic_messages", { max_tokens: 1000 }, 4000, 4096)).toEqual({ promptTokens: 1000, outputTokens: 1000 });
    expect(estimateRequest("openai_responses", { max_output_tokens: 50 }, 40, 4096)).toEqual({ promptTokens: 10, outputTokens: 50 });
    expect(estimateRequest("openai_chat", { max_completion_tokens: 100, max_tokens: 5, n: 3 }, 8, 4096)).toEqual({ promptTokens: 2, outputTokens: 300 });
  });

  it("falls back to the default and ignores junk", () => {
    expect(estimateRequest("openai_chat", { max_tokens: "lots", n: -1 }, 1, 4096)).toEqual({ promptTokens: 1, outputTokens: 4096 });
  });
});
