"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { friendlyDbError, type ActionState } from "@/lib/action-state";
import { requireAdminAction } from "@/lib/context";

const capSchema = z.object({
  scope: z.union([z.literal("org"), z.uuid()]),
  period: z.enum(["day", "month"]),
  limit_usd: z.coerce.number().positive("The cap must be more than $0.").max(10_000_000).multipleOf(0.01, "Use dollars and cents."),
});

/** Creates the cap for a scope and period, or updates its limit if one exists. */
export async function saveCap(_prev: ActionState, form: FormData): Promise<ActionState> {
  const ctx = await requireAdminAction();
  const parsed = capSchema.safeParse({ scope: form.get("scope"), period: form.get("period"), limit_usd: form.get("limit_usd") });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message };
  const agentId = parsed.data.scope === "org" ? null : parsed.data.scope;

  let existing = ctx.supabase.from("caps").select("id").eq("org_id", ctx.org.id).eq("period", parsed.data.period);
  existing = agentId ? existing.eq("agent_id", agentId) : existing.is("agent_id", null);
  const { data: found } = await existing.maybeSingle<{ id: string }>();

  const { error } = found
    ? await ctx.supabase.from("caps").update({ limit_usd: parsed.data.limit_usd, enabled: true, updated_at: new Date().toISOString() }).eq("id", found.id)
    : await ctx.supabase
        .from("caps")
        .insert({ org_id: ctx.org.id, agent_id: agentId, period: parsed.data.period, limit_usd: parsed.data.limit_usd, created_by: ctx.user.id });
  if (error) return { error: friendlyDbError(error) };
  revalidatePath("/caps");
  revalidatePath("/onboarding");
  return { ok: true, message: found ? "Cap updated." : "Cap created. It applies to the next request." };
}

export async function toggleCap(form: FormData): Promise<void> {
  const ctx = await requireAdminAction();
  const id = z.uuid().parse(form.get("cap_id"));
  const enabled = form.get("enabled") === "true";
  const { error } = await ctx.supabase.from("caps").update({ enabled, updated_at: new Date().toISOString() }).eq("id", id).eq("org_id", ctx.org.id);
  if (error) throw new Error(friendlyDbError(error));
  revalidatePath("/caps");
}

export async function deleteCap(form: FormData): Promise<void> {
  const ctx = await requireAdminAction();
  const id = z.uuid().parse(form.get("cap_id"));
  const { error } = await ctx.supabase.from("caps").delete().eq("id", id).eq("org_id", ctx.org.id);
  if (error) throw new Error(friendlyDbError(error));
  revalidatePath("/caps");
}
