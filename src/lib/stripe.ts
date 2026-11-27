import Stripe from "stripe";

/**
 * Turns a Stripe webhook event into the payload apply_stripe_event() stores.
 * Pure apart from the injected subscription lookup, so it is unit-tested.
 * Returns null for events AgentLedger does not act on.
 */
export interface SubscriptionPayload {
  event_id: string;
  event_type: string;
  event_created: number;
  org_id: string | null;
  customer_id: string | null;
  subscription_id: string | null;
  status: string | null;
  price_id: string | null;
  current_period_end: number | null;
  cancel_at_period_end: boolean;
}

export const HANDLED_EVENTS = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
]);

function idOf(v: string | { id: string } | null | undefined): string | null {
  if (!v) return null;
  return typeof v === "string" ? v : v.id;
}

export function fromSubscription(
  event: { id: string; type: string; created: number },
  sub: Stripe.Subscription,
  orgIdHint: string | null,
): SubscriptionPayload {
  const item = sub.items?.data?.[0];
  return {
    event_id: event.id,
    event_type: event.type,
    event_created: event.created,
    org_id: (sub.metadata?.org_id as string | undefined) ?? orgIdHint,
    customer_id: idOf(sub.customer),
    subscription_id: sub.id,
    status: event.type === "customer.subscription.deleted" ? "canceled" : sub.status,
    price_id: item?.price?.id ?? null,
    current_period_end: item?.current_period_end ?? null,
    cancel_at_period_end: Boolean(sub.cancel_at_period_end),
  };
}

export async function payloadFromEvent(
  event: Stripe.Event,
  retrieveSubscription: (id: string) => Promise<Stripe.Subscription>,
): Promise<SubscriptionPayload | null> {
  if (!HANDLED_EVENTS.has(event.type)) return null;
  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.mode !== "subscription") return null;
    const subId = idOf(session.subscription);
    if (!subId) return null;
    const orgId = session.metadata?.org_id ?? session.client_reference_id ?? null;
    return fromSubscription(event, await retrieveSubscription(subId), orgId);
  }
  return fromSubscription(event, event.data.object as Stripe.Subscription, null);
}

let client: Stripe | undefined;

export function stripeClient(secretKey: string): Stripe {
  client ??= new Stripe(secretKey, { maxNetworkRetries: 2, timeout: 20_000, appInfo: { name: "AgentLedger" } });
  return client;
}

export const ACTIVE_STATUSES = new Set(["active", "trialing", "past_due"]);
