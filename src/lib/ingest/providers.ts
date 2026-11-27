/**
 * Upstream providers the proxy forwards to. Only these endpoints are proxied,
 * so the proxy can never be used as an open relay.
 */

export type ProviderId = "openai" | "anthropic" | "xai";
export type EndpointKind = "openai_chat" | "openai_responses" | "anthropic_messages";

export interface ProviderConfig {
  id: ProviderId;
  baseUrl: string;
  /** Path after /api/v1/proxy/<provider>/ -> how to read usage from it. */
  endpoints: Record<string, EndpointKind>;
}

export const PROVIDERS: Record<ProviderId, ProviderConfig> = {
  openai: {
    id: "openai",
    baseUrl: "https://api.openai.com",
    endpoints: { "v1/chat/completions": "openai_chat", "v1/responses": "openai_responses" },
  },
  anthropic: {
    id: "anthropic",
    baseUrl: "https://api.anthropic.com",
    endpoints: { "v1/messages": "anthropic_messages" },
  },
  // xAI's API is OpenAI-compatible for chat completions.
  xai: {
    id: "xai",
    baseUrl: "https://api.x.ai",
    endpoints: { "v1/chat/completions": "openai_chat" },
  },
};

export function getProvider(id: string): ProviderConfig | undefined {
  return Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id as ProviderId] : undefined;
}

/** Request headers passed through to the provider. Everything else is dropped. */
export const FORWARDED_REQUEST_HEADERS = [
  "authorization",
  "x-api-key",
  "anthropic-version",
  "anthropic-beta",
  "openai-organization",
  "openai-project",
  "openai-beta",
  "idempotency-key",
  "accept",
  "user-agent",
] as const;

/** Response headers not copied back (hop-by-hop, or invalid after fetch decoded the body). */
export const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "set-cookie",
]);

/** Guess the provider of a model name when telemetry does not say. */
export function inferProviderFromModel(model: string): ProviderId | undefined {
  const m = model.toLowerCase();
  if (m.startsWith("claude")) return "anthropic";
  if (m.startsWith("grok")) return "xai";
  if (m.startsWith("gpt") || m.startsWith("chat-latest") || /^o\d/.test(m)) return "openai";
  return undefined;
}

const PROVIDER_ALIASES: Record<string, ProviderId> = {
  openai: "openai",
  anthropic: "anthropic",
  xai: "xai",
  "x.ai": "xai",
  x_ai: "xai",
};

/**
 * Normalise an OTel gen_ai provider/system value. Unknown providers (including
 * clouds that resell these models, such as aws.bedrock or azure.ai.openai,
 * whose prices differ from first-party prices) are kept lowercased so the span
 * is still logged, just unpriced.
 */
export function normalizeProvider(value: string | undefined, model: string): string | undefined {
  if (value && value.trim()) {
    const v = value.trim().toLowerCase();
    return PROVIDER_ALIASES[v] ?? v;
  }
  return inferProviderFromModel(model);
}
