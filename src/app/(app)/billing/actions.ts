"use server";

import { redirect } from "next/navigation";
import { requireAdminAction } from "@/lib/context";
import { billingConfigured, serverEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import { ensureStripeCustomer } from "@/lib/server/billing";
import { stripeClient } from "@/lib/stripe";

export async function startCheckout() {
  const ctx = await requireAdminAction();
  const env = serverEnv();
  if (!billingConfigured(env)) redirect("/billing?error=not_configured");
  let url: string | null = null;
  try {
    const customer = await ensureStripeCustomer(ctx.org.id, ctx.org.name);
    const session = await stripeClient(env.STRIPE_SECRET_KEY!).checkout.sessions.create({
      mode: "subscription",
      customer,
      client_reference_id: ctx.org.id,
      line_items: [{ price: env.STRIPE_PRICE_ID!, quantity: 1 }],
      allow_promotion_codes: true,
      metadata: { org_id: ctx.org.id },
      subscription_data: { metadata: { org_id: ctx.org.id }, ...(env.STRIPE_TRIAL_DAYS > 0 ? { trial_period_days: env.STRIPE_TRIAL_DAYS } : {}) },
      success_url: `${env.NEXT_PUBLIC_APP_URL}/billing?checkout=success`,
      cancel_url: `${env.NEXT_PUBLIC_APP_URL}/billing?checkout=canceled`,
    });
    url = session.url;
  } catch (err) {
    logger.error("checkout_create_failed", { org_id: ctx.org.id, err });
  }
  redirect(url ?? "/billing?error=checkout");
}

export async function openBillingPortal() {
  const ctx = await requireAdminAction();
  const env = serverEnv();
  if (!billingConfigured(env)) redirect("/billing?error=not_configured");
  let url: string | null = null;
  try {
    const customer = await ensureStripeCustomer(ctx.org.id, ctx.org.name);
    const session = await stripeClient(env.STRIPE_SECRET_KEY!).billingPortal.sessions.create({ customer, return_url: `${env.NEXT_PUBLIC_APP_URL}/billing` });
    url = session.url;
  } catch (err) {
    logger.error("portal_create_failed", { org_id: ctx.org.id, err });
  }
  redirect(url ?? "/billing?error=portal");
}
