import type { EndpointKind } from "./providers";

/**
 * Upper-bound estimate of a request's tokens, used to reserve budget before
 * the request is forwarded. Over-estimating is safe (the reservation is
 * swapped for the real cost afterwards); under-estimating lets a request
 * overshoot a cap by the difference, so the estimate leans high.
 *
 * Prompt: ~4 bytes of request JSON per token. JSON punctuation and base64
 * images make this an over-estimate for most requests, which is the safe side.
 * Output: the request's own max output setting, else a configured default.
 */
export interface RequestEstimate {
  promptTokens: number;
  outputTokens: number;
}

const MAX_PROMPT_ESTIMATE = 2_000_000;
const MAX_OUTPUT_ESTIMATE = 1_000_000;

function positiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

export function maxOutputTokens(kind: EndpointKind, body: Record<string, unknown>): number | undefined {
  switch (kind) {
    case "anthropic_messages":
      return positiveInt(body.max_tokens);
    case "openai_responses":
      return positiveInt(body.max_output_tokens);
    case "openai_chat":
      return positiveInt(body.max_completion_tokens) ?? positiveInt(body.max_tokens);
  }
}

export function estimateRequest(
  kind: EndpointKind,
  body: Record<string, unknown>,
  bodyBytes: number,
  defaultMaxOutputTokens: number,
): RequestEstimate {
  const promptTokens = Math.min(Math.ceil(bodyBytes / 4), MAX_PROMPT_ESTIMATE);
  // Chat Completions can return n choices, each up to the max.
  const choices = kind === "openai_chat" ? Math.min(positiveInt(body.n) ?? 1, 128) : 1;
  const perChoice = maxOutputTokens(kind, body) ?? defaultMaxOutputTokens;
  return { promptTokens, outputTokens: Math.min(perChoice * choices, MAX_OUTPUT_ESTIMATE) };
}
