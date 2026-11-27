import { describe, expect, it } from "vitest";
import { SseJsonParser } from "@/lib/ingest/sse";
import { StreamUsageAccumulator, promptTokens, usageFromAnthropic, usageFromOpenAI, usageFromResponseBody } from "@/lib/ingest/usage";

describe("usageFromOpenAI", () => {
  it("splits cached prompt tokens out of chat completions usage", () => {
    expect(usageFromOpenAI({ prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 400 } })).toEqual({
      inputTokens: 600,
      cachedInputTokens: 400,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 200,
    });
  });

  it("reads Responses API usage", () => {
    const u = usageFromOpenAI({ input_tokens: 50, output_tokens: 70, total_tokens: 120, input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 30 } });
    expect(u).toMatchObject({ inputTokens: 40, cachedInputTokens: 10, outputTokens: 70 });
  });

  it("keeps reasoning tokens inside the completion count when the total says so", () => {
    const u = usageFromOpenAI({ prompt_tokens: 10, completion_tokens: 100, total_tokens: 110, completion_tokens_details: { reasoning_tokens: 60 } });
    expect(u?.outputTokens).toBe(100);
  });

  it("adds reasoning tokens reported outside the completion count", () => {
    const u = usageFromOpenAI({ prompt_tokens: 10, completion_tokens: 40, total_tokens: 110, completion_tokens_details: { reasoning_tokens: 60 } });
    expect(u?.outputTokens).toBe(100);
  });

  it("never lets cached exceed the prompt or go negative", () => {
    expect(usageFromOpenAI({ prompt_tokens: 5, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 50 } })).toMatchObject({ inputTokens: 0, cachedInputTokens: 5 });
    expect(usageFromOpenAI({ prompt_tokens: -5, completion_tokens: "7" })).toMatchObject({ inputTokens: 0, outputTokens: 0 });
  });

  it("returns null when there is no usage", () => {
    expect(usageFromOpenAI(undefined)).toBeNull();
    expect(usageFromOpenAI({})).toBeNull();
  });
});

describe("usageFromAnthropic", () => {
  it("keeps cache reads and writes separate from input", () => {
    const u = usageFromAnthropic({ input_tokens: 20, output_tokens: 300, cache_read_input_tokens: 5000, cache_creation_input_tokens: 1000 });
    expect(u).toEqual({ inputTokens: 20, cachedInputTokens: 5000, cacheWriteTokens: 1000, cacheWrite1hTokens: 0, outputTokens: 300 });
    expect(promptTokens(u!)).toBe(6020);
  });

  it("splits 1-hour cache writes using the cache_creation breakdown", () => {
    const u = usageFromAnthropic({
      input_tokens: 1,
      output_tokens: 2,
      cache_creation_input_tokens: 900,
      cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 300 },
    });
    expect(u).toMatchObject({ cacheWriteTokens: 600, cacheWrite1hTokens: 300 });
  });
});

describe("usageFromResponseBody", () => {
  it("reads the reported model", () => {
    expect(usageFromResponseBody("anthropic_messages", { model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 2 } }).model).toBe("claude-opus-5-5");
  });
});

function feed(kind: ConstructorParameters<typeof StreamUsageAccumulator>[0], sse: string, chunkSize = 7) {
  const acc = new StreamUsageAccumulator(kind);
  const parser = new SseJsonParser((d) => acc.push(d));
  for (let i = 0; i < sse.length; i += chunkSize) parser.push(sse.slice(i, i + chunkSize));
  parser.end();
  return acc;
}

describe("StreamUsageAccumulator", () => {
  it("reads usage from the final chat completions chunk", () => {
    const sse = [
      'data: {"model":"gpt-6.2-sol-2026-03-05","choices":[{"delta":{"content":"Hi"}}],"usage":null}',
      'data: {"model":"gpt-6.2-sol-2026-03-05","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const acc = feed("openai_chat", sse);
    expect(acc.complete).toBe(true);
    expect(acc.model).toBe("gpt-6.2-sol-2026-03-05");
    expect(acc.result()).toMatchObject({ inputTokens: 12, outputTokens: 3 });
  });

  it("reads usage from response.completed", () => {
    const sse = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"x"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-6.1-sol","usage":{"input_tokens":9,"output_tokens":4,"total_tokens":13}}}\n\n';
    const acc = feed("openai_responses", sse, 5);
    expect(acc.complete).toBe(true);
    expect(acc.result()).toMatchObject({ inputTokens: 9, outputTokens: 4 });
  });

  it("merges anthropic message_start and cumulative message_delta (CRLF)", () => {
    const sse = [
      'event: message_start\r\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":25,"cache_read_input_tokens":100,"output_tokens":1}}}',
      'event: content_block_delta\r\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}',
      'event: message_delta\r\ndata: {"type":"message_delta","usage":{"output_tokens":42}}',
      'event: message_stop\r\ndata: {"type":"message_stop"}',
      "",
    ].join("\r\n\r\n");
    const acc = feed("anthropic_messages", sse, 3);
    expect(acc.complete).toBe(true);
    expect(acc.result()).toMatchObject({ inputTokens: 25, cachedInputTokens: 100, outputTokens: 42 });
    expect(acc.model).toBe("claude-sonnet-5-5");
  });

  it("is incomplete when an anthropic stream ends before message_delta", () => {
    const acc = feed("anthropic_messages", 'data: {"type":"message_start","message":{"usage":{"input_tokens":25,"output_tokens":1}}}\n\n');
    expect(acc.complete).toBe(false);
  });

  it("is incomplete when chat completions never sends usage", () => {
    expect(feed("openai_chat", 'data: {"choices":[]}\n\ndata: [DONE]\n\n').complete).toBe(false);
  });
});

describe("SseJsonParser", () => {
  it("ignores non-JSON data and drops oversized events", () => {
    const seen: unknown[] = [];
    const p = new SseJsonParser((d) => seen.push(d), { maxBufferBytes: 10 });
    p.push("data: not json\n\n");
    p.push("data: " + "x".repeat(50));
    p.push("\n\ndata: {\"a\":1}\n\n");
    expect(seen).toEqual([{ a: 1 }]);
  });

  it("joins multi-line data fields", () => {
    const seen: unknown[] = [];
    const p = new SseJsonParser((d) => seen.push(d));
    p.push('data: {"a":\ndata: 2}\n\n');
    expect(seen).toEqual([{ a: 2 }]);
  });
});
