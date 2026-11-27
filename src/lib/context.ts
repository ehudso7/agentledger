import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { ACTIVE_STATUSES } from "@/lib/stripe";
import { supabaseServer } from "@/lib/supabase/server";

export const ACTIVE_ORG_COOKIE = "al_org";

export type Role = "owner" | "admin" | "member";

export interface OrgSummary {
  id: string;
  name: string;
  role: Role;
  onboardingCompletedAt: string | null;
}

export interface SubscriptionSummary {
  status: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
}

interface MembershipRow {
  role: Role;
  organizations: { id: string; name: string; onboarding_completed_at: string | null } | null;
}

/** The signed-in user, their organizations and the active one. Cached per request. */
export const getContext = cache(async () => {
  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, user: null, orgs: [] as OrgSummary[], org: null, subscription: null, subscribed: false } as const;

  const { data, error } = await supabase
    .from("memberships")
    .select("role, organizations(id, name, onboarding_completed_at)")
    .eq("user_id", user.id)
    .order("created_at", { ascending: true })
    .returns<MembershipRow[]>();
  if (error) throw new Error(`Could not load memberships: ${error.message}`);

  const orgs: OrgSummary[] = (data ?? [])
    .filter((m) => m.organizations)
    .map((m) => ({ id: m.organizations!.id, name: m.organizations!.name, role: m.role, onboardingCompletedAt: m.organizations!.onboarding_completed_at }));

  const preferred = (await cookies()).get(ACTIVE_ORG_COOKIE)?.value;
  const org = orgs.find((o) => o.id === preferred) ?? orgs[0] ?? null;

  let subscription: SubscriptionSummary | null = null;
  if (org) {
    const { data: sub } = await supabase
      .from("subscriptions")
      .select("status, current_period_end, cancel_at_period_end")
      .eq("org_id", org.id)
      .maybeSingle<SubscriptionSummary>();
    subscription = sub ?? null;
  }
  return { supabase, user, orgs, org, subscription, subscribed: Boolean(subscription && ACTIVE_STATUSES.has(subscription.status)) } as const;
});

export async function requireUser() {
  const ctx = await getContext();
  if (!ctx.user) redirect("/login");
  return { ...ctx, user: ctx.user };
}

export async function requireOrg() {
  const ctx = await requireUser();
  if (!ctx.org) redirect("/orgs/new");
  return { ...ctx, org: ctx.org };
}

/** Pages behind the paywall: dashboard, agents, caps, logs, onboarding, settings. */
export async function requirePaidOrg() {
  const ctx = await requireOrg();
  if (!ctx.subscribed) redirect("/billing");
  return ctx;
}

export function isAdmin(role: Role): boolean {
  return role === "owner" || role === "admin";
}

/** For server actions: returns the context or throws (actions should not redirect on auth failure silently). */
export async function requireAdminAction() {
  const ctx = await getContext();
  if (!ctx.user || !ctx.org) throw new Error("Not signed in.");
  if (!isAdmin(ctx.org.role)) throw new Error("Only owners and admins can do this.");
  return { ...ctx, user: ctx.user, org: ctx.org };
}
