import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Notice, PageHeader } from "@/components/app/page-header";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isAdmin, requireOrg } from "@/lib/context";
import { billingConfigured } from "@/lib/env";
import { formatUtc } from "@/lib/format";
import { syncSubscriptionFromStripe } from "@/lib/server/billing";
import { openBillingPortal, startCheckout } from "./actions";

export const metadata: Metadata = { title: "Billing" };

const ERRORS: Record<string, string> = {
  not_configured: "Billing isn't configured on this deployment (Stripe keys and price are missing).",
  checkout: "Couldn't start checkout. Try again in a moment.",
  portal: "Couldn't open the billing portal. Try again in a moment.",
};

export default async function BillingPage({ searchParams }: { searchParams: Promise<{ checkout?: string; error?: string }> }) {
  const { checkout, error } = await searchParams;
  let ctx = await requireOrg();
  if (checkout === "success" && !ctx.subscribed && billingConfigured()) {
    await syncSubscriptionFromStripe(ctx.org.id);
    ctx = await requireOrg();
  }
  // Fresh subscribers go straight to the 3-step setup.
  if (checkout === "success" && ctx.subscribed && !ctx.org.onboardingCompletedAt && isAdmin(ctx.org.role)) redirect("/onboarding");
  const admin = isAdmin(ctx.org.role);
  const sub = ctx.subscription;

  return (
    <>
      <PageHeader title="Billing" description="AgentLedger is $149 per month per organization." />
      {error && ERRORS[error] && <Notice kind="error">{ERRORS[error]}</Notice>}
      {checkout === "success" && !ctx.subscribed && <Notice>Payment received. Activating your subscription; refresh in a few seconds.</Notice>}
      {checkout === "canceled" && <Notice>Checkout was canceled. Nothing was charged.</Notice>}

      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            AgentLedger plan
            {sub ? <Badge variant={ctx.subscribed ? "default" : "destructive"}>{sub.status.replace("_", " ")}</Badge> : <Badge variant="outline">not subscribed</Badge>}
          </CardTitle>
          <CardDescription>Unlimited agents, caps, real-time dashboard, logs with CSV export, Slack and email alerts.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {sub?.current_period_end && (
            <p className="text-sm text-muted-foreground">
              {sub.cancel_at_period_end ? "Ends" : "Renews"} {formatUtc(sub.current_period_end)}
            </p>
          )}
          {sub?.status === "past_due" && <Notice kind="error">Your last payment failed. Update your card to keep proxy access.</Notice>}
          {!admin && <p className="text-sm text-muted-foreground">Only owners and admins can manage billing.</p>}
          {admin && (
            <div className="flex flex-wrap gap-3">
              {!ctx.subscribed && (
                <form action={startCheckout}>
                  <Button type="submit">Subscribe for $149/month</Button>
                </form>
              )}
              {sub && (
                <form action={openBillingPortal}>
                  <Button type="submit" variant="outline">
                    Manage billing
                  </Button>
                </form>
              )}
              {ctx.subscribed && !ctx.org.onboardingCompletedAt && (
                <Link href="/onboarding" className={buttonVariants()}>
                  Continue setup
                </Link>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </>
  );
}
