import "server-only";
import type Stripe from "stripe";
import { serverEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import { fromSubscription, stripeClient } from "@/lib/stripe";
import { supabaseAdmin } from "@/lib/supabase/admin";

/** Returns the org's Stripe customer id, creating the customer once (idempotent per org). */
export async function ensureStripeCustomer(orgId: string, orgName: string): Promise<string> {
  const env = serverEnv();
  const admin = supabaseAdmin();
  const { data: org, error } = await admin.from("organizations").select("stripe_customer_id").eq("id", orgId).single<{ stripe_customer_id: string | null }>();
  if (error) throw new Error(error.message);
  if (org.stripe_customer_id) return org.stripe_customer_id;

  const stripe = stripeClient(env.STRIPE_SECRET_KEY!);
  const customer = await stripe.customers.create({ name: orgName, metadata: { org_id: orgId } }, { idempotencyKey: `agentledger-org-customer-${orgId}` });
  // Only set if still empty, so two concurrent checkouts cannot overwrite each other.
  const { error: updateError } = await admin.from("organizations").update({ stripe_customer_id: customer.id }).eq("id", orgId).is("stripe_customer_id", null);
  if (updateError) throw new Error(updateError.message);
  const { data: again } = await admin.from("organizations").select("stripe_customer_id").eq("id", orgId).single<{ stripe_customer_id: string | null }>();
  return again?.stripe_customer_id ?? customer.id;
}

/**
 * Pulls the customer's current subscription from Stripe and stores it. Used
 * when the user returns from Checkout, so access does not wait on the webhook.
 */
export async function syncSubscriptionFromStripe(orgId: string): Promise<void> {
  const env = serverEnv();
  const admin = supabaseAdmin();
  const { data: org } = await admin.from("organizations").select("stripe_customer_id").eq("id", orgId).single<{ stripe_customer_id: string | null }>();
  if (!org?.stripe_customer_id) return;
  const stripe = stripeClient(env.STRIPE_SECRET_KEY!);
  const subs = await stripe.subscriptions.list({ customer: org.stripe_customer_id, status: "all", limit: 1 });
  const sub: Stripe.Subscription | undefined = subs.data[0];
  if (!sub) return;
  const now = Math.floor(Date.now() / 1000);
  const payload = fromSubscription({ id: `sync:${sub.id}:${now}`, type: "sync", created: now }, sub, orgId);
  const { error } = await admin.rpc("apply_stripe_event", { p: payload });
  if (error) logger.error("subscription_sync_failed", { org_id: orgId, err: error.message });
}
