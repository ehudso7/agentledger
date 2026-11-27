/** Copy-paste configuration shown during onboarding. `key` may be a placeholder. */
export function setupSnippets(appUrl: string, key: string) {
  const base = appUrl.replace(/\/$/, "");
  return {
    openaiTs: `import OpenAI from "openai";

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY, // your OpenAI key, passed through, never stored
  baseURL: "${base}/api/v1/proxy/openai/v1",
  defaultHeaders: { "x-agentledger-key": "${key}" },
});`,
    anthropicTs: `import Anthropic from "@anthropic-ai/sdk";

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY, // passed through, never stored
  baseURL: "${base}/api/v1/proxy/anthropic",
  defaultHeaders: { "x-agentledger-key": "${key}" },
});`,
    xaiTs: `import OpenAI from "openai";

// xAI's API is OpenAI-compatible.
const grok = new OpenAI({
  apiKey: process.env.XAI_API_KEY,
  baseURL: "${base}/api/v1/proxy/xai/v1",
  defaultHeaders: { "x-agentledger-key": "${key}" },
});`,
    python: `from openai import OpenAI
from anthropic import Anthropic

openai = OpenAI(base_url="${base}/api/v1/proxy/openai/v1",
                default_headers={"x-agentledger-key": "${key}"})
claude = Anthropic(base_url="${base}/api/v1/proxy/anthropic",
                   default_headers={"x-agentledger-key": "${key}"})`,
    curl: `curl ${base}/api/v1/proxy/openai/v1/chat/completions \\
  -H "Authorization: Bearer $OPENAI_API_KEY" \\
  -H "x-agentledger-key: ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-6.2-sol","max_completion_tokens":200,"messages":[{"role":"user","content":"Hello"}]}'`,
    otelEnv: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${base}/api/v1/otlp/v1/traces
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_TRACES_HEADERS=x-agentledger-key=${key}`,
    otelCollector: `# For SDKs that only export protobuf/gRPC: run a stock OpenTelemetry Collector.
exporters:
  otlphttp/agentledger:
    traces_endpoint: ${base}/api/v1/otlp/v1/traces
    encoding: json
    headers:
      x-agentledger-key: \${env:AGENTLEDGER_KEY}
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [otlphttp/agentledger]`,
  };
}
