import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { serverEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import { payloadFromEvent, stripeClient } from "@/lib/stripe";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

/**
 * Stripe webhook. The signature is verified against the raw body before
 * anything is read. Processing is idempotent per event id and ignores
 * events older than the stored state, so Stripe's retries and out-of-order
 * delivery are safe. Returns 500 on storage errors so Stripe retries.
 */
export async function POST(req: Request) {
  const env = serverEnv();
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) {
    return NextResponse.json({ error: "billing not configured" }, { status: 503 });
  }
  const signature = req.headers.get("stripe-signature");
  if (!signature) return NextResponse.json({ error: "missing signature" }, { status: 400 });

  const stripe = stripeClient(env.STRIPE_SECRET_KEY);
  const raw = await req.text();
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(raw, signature, env.STRIPE_WEBHOOK_SECRET);
  } catch {
    logger.warn("stripe_webhook_bad_signature");
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }

  const log = logger.child({ stripe_event_id: event.id, stripe_event_type: event.type });
  try {
    const payload = await payloadFromEvent(event, (id) => stripe.subscriptions.retrieve(id));
    if (!payload) return NextResponse.json({ received: true, ignored: true });
    const { data, error } = await supabaseAdmin().rpc("apply_stripe_event", { p: payload });
    if (error) throw new Error(error.message);
    log.info("stripe_event_applied", { result: data, status: payload.status });
    return NextResponse.json({ received: true });
  } catch (err) {
    log.error("stripe_webhook_failed", { err });
    return NextResponse.json({ error: "processing failed" }, { status: 500 });
  }
}
