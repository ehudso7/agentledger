import type { EndpointKind } from "./providers";

/**
 * Token usage in billing buckets. `inputTokens` are uncached prompt tokens;
 * cache reads and cache writes are separate because they are priced
 * differently. `outputTokens` include reasoning tokens (billed as output).
 */
export interface NormalizedUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
}

export const ZERO_USAGE: NormalizedUsage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 0,
};

export function promptTokens(u: NormalizedUsage): number {
  return u.inputTokens + u.cachedInputTokens + u.cacheWriteTokens + u.cacheWrite1hTokens;
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function n(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function has(v: unknown): boolean {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * OpenAI-style usage, shared by Chat Completions (prompt_/completion_tokens),
 * the Responses API (input_/output_tokens) and xAI's compatible API.
 *
 * Cached tokens are a subset of the prompt count. Reasoning tokens are
 * normally included in the completion count; if a provider reports them
 * outside it (total = prompt + completion + reasoning), they are added so
 * they are not missed.
 */
export function usageFromOpenAI(usage: unknown): NormalizedUsage | null {
  if (!isObject(usage)) return null;
  const promptRaw = has(usage.prompt_tokens) ? usage.prompt_tokens : usage.input_tokens;
  const completionRaw = has(usage.completion_tokens) ? usage.completion_tokens : usage.output_tokens;
  if (!has(promptRaw) && !has(completionRaw)) return null;
  const prompt = n(promptRaw);
  const completion = n(completionRaw);
  const promptDetails = isObject(usage.prompt_tokens_details) ? usage.prompt_tokens_details : isObject(usage.input_tokens_details) ? usage.input_tokens_details : {};
  const completionDetails = isObject(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : isObject(usage.output_tokens_details)
      ? usage.output_tokens_details
      : {};
  const cached = Math.min(n(promptDetails.cached_tokens), prompt);
  const reasoning = n(completionDetails.reasoning_tokens);
  const total = has(usage.total_tokens) ? n(usage.total_tokens) : undefined;
  const reasoningOutside = reasoning > 0 && total !== undefined && total === prompt + completion + reasoning;
  return {
    inputTokens: prompt - cached,
    cachedInputTokens: cached,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: completion + (reasoningOutside ? reasoning : 0),
  };
}

/**
 * Anthropic Messages usage: input_tokens excludes cache reads and writes,
 * which are reported separately. When the cache_creation breakdown is present,
 * 1-hour writes are split out because they cost more than 5-minute writes.
 */
export function usageFromAnthropic(usage: unknown): NormalizedUsage | null {
  if (!isObject(usage)) return null;
  if (!has(usage.input_tokens) && !has(usage.output_tokens)) return null;
  const totalWrite = n(usage.cache_creation_input_tokens);
  let write1h = 0;
  if (isObject(usage.cache_creation)) write1h = Math.min(n(usage.cache_creation.ephemeral_1h_input_tokens), totalWrite || Infinity);
  if (!totalWrite && isObject(usage.cache_creation)) {
    // Only the breakdown was sent.
    const w5 = n(usage.cache_creation.ephemeral_5m_input_tokens);
    return {
      inputTokens: n(usage.input_tokens),
      cachedInputTokens: n(usage.cache_read_input_tokens),
      cacheWriteTokens: w5,
      cacheWrite1hTokens: write1h,
      outputTokens: n(usage.output_tokens),
    };
  }
  return {
    inputTokens: n(usage.input_tokens),
    cachedInputTokens: n(usage.cache_read_input_tokens),
    cacheWriteTokens: Math.max(totalWrite - write1h, 0),
    cacheWrite1hTokens: write1h,
    outputTokens: n(usage.output_tokens),
  };
}

export interface ExtractedUsage {
  usage: NormalizedUsage | null;
  model?: string;
}

/** Usage from a complete (non-streaming) JSON response body. */
export function usageFromResponseBody(kind: EndpointKind, body: unknown): ExtractedUsage {
  if (!isObject(body)) return { usage: null };
  const model = typeof body.model === "string" ? body.model : undefined;
  if (kind === "anthropic_messages") return { usage: usageFromAnthropic(body.usage), model };
  return { usage: usageFromOpenAI(body.usage), model };
}

/**
 * Folds streamed SSE event payloads into a final usage figure.
 * - Chat Completions: the last chunk carries `usage` when stream_options.include_usage is true.
 * - Responses API: `response.completed` / `response.incomplete` / `response.failed` carry `response.usage`.
 * - Anthropic: `message_start` carries input and cache counts, `message_delta` the cumulative output count.
 */
export class StreamUsageAccumulator {
  private usage: NormalizedUsage | null = null;
  private anthropic: Json = {};
  private sawMessageDelta = false;
  model: string | undefined;

  constructor(private readonly kind: EndpointKind) {}

  push(event: unknown): void {
    if (!isObject(event)) return;
    switch (this.kind) {
      case "openai_chat": {
        if (typeof event.model === "string") this.model = event.model;
        const u = usageFromOpenAI(event.usage);
        if (u) this.usage = u;
        break;
      }
      case "openai_responses": {
        const response = isObject(event.response) ? event.response : undefined;
        if (response && typeof response.model === "string") this.model = response.model;
        if (response && typeof event.type === "string" && /^response\.(completed|incomplete|failed)$/.test(event.type)) {
          const u = usageFromOpenAI(response.usage);
          if (u) this.usage = u;
        }
        break;
      }
      case "anthropic_messages": {
        if (event.type === "message_start" && isObject(event.message)) {
          if (typeof event.message.model === "string") this.model = event.message.model;
          if (isObject(event.message.usage)) this.anthropic = { ...event.message.usage };
        } else if (event.type === "message_delta" && isObject(event.usage)) {
          this.sawMessageDelta = true;
          // Delta counts are cumulative; any field present replaces the earlier value.
          for (const [k, v] of Object.entries(event.usage)) if (v !== null && v !== undefined) this.anthropic[k] = v;
        }
        const u = usageFromAnthropic(this.anthropic);
        if (u) this.usage = u;
        break;
      }
    }
  }

  /** True only when the stream reported a final usage figure. */
  get complete(): boolean {
    if (!this.usage) return false;
    // Anthropic sends input in message_start and the final output count in message_delta.
    return this.kind === "anthropic_messages" ? this.sawMessageDelta : true;
  }

  result(): NormalizedUsage | null {
    return this.usage;
  }
}
