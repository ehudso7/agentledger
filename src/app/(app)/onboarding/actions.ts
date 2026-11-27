"use server";

import { redirect } from "next/navigation";
import type { ActionState } from "@/lib/action-state";
import { requireAdminAction } from "@/lib/context";
import { logger } from "@/lib/logger";
import { agentSchema, createAgentWithKey } from "@/lib/server/agents";

export interface OnboardingAgentState extends ActionState {
  agentId?: string;
  agentName?: string;
  key?: string;
}

export async function createFirstAgent(_prev: OnboardingAgentState, form: FormData): Promise<OnboardingAgentState> {
  const ctx = await requireAdminAction();
  const parsed = agentSchema.safeParse({ name: form.get("name"), description: form.get("description") ?? undefined });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message };
  const result = await createAgentWithKey(ctx, parsed.data);
  if ("error" in result) return { error: result.error };
  return { ok: true, agentId: result.agentId, agentName: parsed.data.name, key: result.key };
}

export async function finishOnboarding(): Promise<void> {
  const ctx = await requireAdminAction();
  const { error } = await ctx.supabase.rpc("complete_onboarding", { p_org: ctx.org.id });
  if (error) logger.error("complete_onboarding_failed", { org_id: ctx.org.id, err: error.message });
  redirect("/dashboard");
}
