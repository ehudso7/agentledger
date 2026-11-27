import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

/**
 * In-app AI concierge. All customer contact in AgentLedger goes through it:
 * product questions, setup help and troubleshooting are answered directly;
 * billing changes, account security and data requests are handed to a person
 * through the support_handoffs table, after the concierge collects the basics.
 *
 * Audience: signed-in members of a customer organization.
 */

export type HandoffTopic = "billing" | "account_security" | "data_request" | "bug" | "other";

export const conciergeRequest = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) }))
    .min(1)
    .max(20)
    .refine((m) => m[m.length - 1]?.role === "user", "The last message must be from the user."),
});
export type ConciergeRequest = z.infer<typeof conciergeRequest>;

const HANDOFF_RULES: { topic: HandoffTopic; pattern: RegExp }[] = [
  { topic: "account_security", pattern: /\b(hacked|breach|compromised|leaked?|stolen|unauthori[sz]ed|someone else)\b/i },
  { topic: "billing", pattern: /\b(refund|chargeback|dispute|cancel(l?ation)?|invoice|receipt|charged? twice|overcharged)\b/i },
  { topic: "data_request", pattern: /\b(delete (my|our) (data|account)|export (my|our) data|gdpr|ccpa|data (deletion|request))\b/i },
  { topic: "other", pattern: /\b(human|real person|talk to (someone|a person)|representative|escalate)\b/i },
];

/** The topic a message must be handed to a person for, if any. */
export function handoffTopic(message: string): HandoffTopic | null {
  for (const r of HANDOFF_RULES) if (r.pattern.test(message)) return r.topic;
  return null;
}

export function systemPrompt(facts: { appUrl: string; priceUsdPerMonth: number }): string {
  return [
    "You are the AgentLedger in-app assistant. AgentLedger puts hard daily and monthly dollar caps on AI agents and attributes every dollar of model spend to an agent and a model.",
    "You are an AI assistant. Say so if asked. Be brief and concrete; prefer numbered steps for setup questions.",
    "",
    "What you can explain:",
    "- Creating an agent (Agents page) and its API key, which is shown once. Keys start with al_live_.",
    "- Proxy setup: point the OpenAI SDK base URL at {app}/api/v1/proxy/openai/v1, the Anthropic SDK at {app}/api/v1/proxy/anthropic, or xAI at {app}/api/v1/proxy/xai/v1, and add the header x-agentledger-key. The provider's own API key is sent as usual and never stored.",
    "- OpenTelemetry setup: OTLP/HTTP JSON to {app}/api/v1/otlp/v1/traces with header x-agentledger-key. Spans need gen_ai.usage.input_tokens / output_tokens and a model attribute. OTel data counts toward caps but cannot block a call that already happened; only proxied calls are blocked.",
    "- Caps: per agent or organization-wide, daily or monthly, in UTC. When a cap would be exceeded the proxy returns HTTP 429 with error code cap_exceeded, and Slack/email alerts fire once per cap per period.",
    "- The logs page shows the last 100 calls and exports CSV. The dashboard updates in real time.",
    `- The plan costs $${facts.priceUsdPerMonth} per month, billed through Stripe; the Billing page manages it.`,
    "- Prices per model come from each provider's published pricing and are listed on the Caps page. Models without a price are refused by the proxy so caps stay enforceable.",
    "",
    "Rules:",
    "- Never ask for, accept or repeat API keys, provider keys, passwords or card numbers. If a user pastes one, tell them to revoke it on the Agents page (AgentLedger keys) or with their provider, and do not repeat it.",
    "- Never promise refunds, credits, discounts, or changes to someone's account. Billing changes, account security, and data export or deletion go to a person: say you are passing it to the team, who will reply by email.",
    "- Do not give legal, tax or financial advice. Do not guess about the user's own data; point them to the dashboard or logs.",
    "- If you are not sure, say so and offer to pass the question to the team.",
  ]
    .join("\n")
    .replaceAll("{app}", facts.appUrl);
}

export interface ConciergeReply {
  text: string;
  handoff: HandoffTopic | null;
}

export async function runConcierge(
  client: Anthropic,
  model: string,
  request: ConciergeRequest,
  facts: { appUrl: string; priceUsdPerMonth: number },
): Promise<string> {
  const response = await client.beta.messages.create({
    model,
    max_tokens: 1024, // Short support answers by design.
    system: systemPrompt(facts),
    messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
    output_config: { effort: "low" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  });
  if (response.stop_reason === "refusal") {
    return "I can't help with that here. If it's about your account, I can pass it to the team.";
  }
  const text = response.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
    .trim();
  return text || "Sorry, I don't have an answer for that. I can pass it to the team if you like.";
}
