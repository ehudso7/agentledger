import Anthropic from "@anthropic-ai/sdk";
import { NextResponse } from "next/server";
import { conciergeRequest, handoffTopic, runConcierge } from "@/lib/concierge";
import { getContext } from "@/lib/context";
import { serverEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const PLAN_PRICE_USD = 149;

export async function POST(req: Request) {
  const ctx = await getContext();
  if (!ctx.user || !ctx.org) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const env = serverEnv();

  const parsed = conciergeRequest.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid request" }, { status: 400 });

  // 20 messages per user per minute, shared across instances.
  const { data: allowed, error: rlError } = await supabaseAdmin().rpc("concierge_rate_limit", { p_user: ctx.user.id });
  if (rlError) logger.warn("concierge_rate_limit_error", { err: rlError.message });
  else if (allowed === false) return NextResponse.json({ error: "Too many messages. Try again in a minute." }, { status: 429 });

  const last = parsed.data.messages[parsed.data.messages.length - 1]!.content;
  const topic = handoffTopic(last);
  if (topic) {
    const summary = parsed.data.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content)
      .join("\n---\n")
      .slice(0, 4000);
    const { error } = await ctx.supabase.from("support_handoffs").insert({ org_id: ctx.org.id, user_id: ctx.user.id, topic, summary });
    if (error) {
      logger.error("handoff_insert_failed", { err: error.message });
      return NextResponse.json({ error: "Could not reach the team right now. Please try again." }, { status: 500 });
    }
    logger.info("concierge_handoff", { org_id: ctx.org.id, topic });
    return NextResponse.json({
      reply: "I've passed this to the AgentLedger team with your message. They'll reply to your account email. Is there anything I can help with in the meantime?",
      handoff: topic,
    });
  }

  if (!env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: "The assistant isn't configured on this deployment." }, { status: 503 });
  }
  try {
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 45_000 });
    const reply = await runConcierge(client, env.CONCIERGE_MODEL, parsed.data, { appUrl: env.NEXT_PUBLIC_APP_URL, priceUsdPerMonth: PLAN_PRICE_USD });
    return NextResponse.json({ reply, handoff: null });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      return NextResponse.json({ error: "The assistant is busy. Try again shortly." }, { status: 503 });
    }
    logger.error("concierge_failed", { err: err instanceof Anthropic.APIError ? `${err.status} ${err.message}` : (err as Error).message });
    return NextResponse.json({ error: "The assistant couldn't answer just now." }, { status: 502 });
  }
}
