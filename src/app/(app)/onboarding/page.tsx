import type { Metadata } from "next";
import { Notice, PageHeader } from "@/components/app/page-header";
import { isAdmin, requirePaidOrg } from "@/lib/context";
import { publicEnv } from "@/lib/env";
import { OnboardingWizard } from "./wizard";

export const metadata: Metadata = { title: "Set up" };

export default async function OnboardingPage() {
  const ctx = await requirePaidOrg();
  if (!isAdmin(ctx.org.role)) {
    return <Notice>Ask an owner or admin of {ctx.org.name} to finish setup.</Notice>;
  }
  const [{ data: agents }, { count }] = await Promise.all([
    ctx.supabase.from("agents").select("id, name").eq("org_id", ctx.org.id).is("archived_at", null).order("created_at").returns<{ id: string; name: string }[]>(),
    ctx.supabase.from("caps").select("id", { count: "exact", head: true }).eq("org_id", ctx.org.id),
  ]);
  return (
    <>
      <PageHeader title="Set up AgentLedger" description="Three steps, about 15 minutes." />
      <OnboardingWizard appUrl={publicEnv().NEXT_PUBLIC_APP_URL} existingAgents={agents ?? []} hasCap={(count ?? 0) > 0} />
    </>
  );
}
