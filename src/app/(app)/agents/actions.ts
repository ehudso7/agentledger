"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { friendlyDbError, type ActionState } from "@/lib/action-state";
import { requireAdminAction } from "@/lib/context";
import { agentSchema, createAgentWithKey, createKeyForAgent } from "@/lib/server/agents";

export interface KeyState extends ActionState {
  key?: string;
  agentName?: string;
}

export async function createAgent(_prev: KeyState, form: FormData): Promise<KeyState> {
  const ctx = await requireAdminAction();
  const parsed = agentSchema.safeParse({ name: form.get("name"), description: form.get("description") ?? undefined });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message };
  const result = await createAgentWithKey(ctx, parsed.data);
  if ("error" in result) return { error: result.error };
  revalidatePath("/agents");
  return { ok: true, key: result.key, agentName: parsed.data.name };
}

export async function createKey(_prev: KeyState, form: FormData): Promise<KeyState> {
  const ctx = await requireAdminAction();
  const agentId = z.uuid().safeParse(form.get("agent_id"));
  const label = z.string().trim().max(80).safeParse(form.get("label") ?? "");
  if (!agentId.success || !label.success) return { error: "Invalid request." };
  const result = await createKeyForAgent(ctx, agentId.data, label.data || null);
  if ("error" in result) return { error: result.error };
  revalidatePath("/agents");
  return { ok: true, key: result.key };
}

export async function revokeKey(form: FormData): Promise<void> {
  const ctx = await requireAdminAction();
  const id = z.uuid().parse(form.get("key_id"));
  const { error } = await ctx.supabase.from("agent_api_keys").update({ revoked_at: new Date().toISOString() }).eq("id", id).eq("org_id", ctx.org.id).is("revoked_at", null);
  if (error) throw new Error(friendlyDbError(error));
  revalidatePath("/agents");
}

export async function archiveAgent(form: FormData): Promise<void> {
  const ctx = await requireAdminAction();
  const id = z.uuid().parse(form.get("agent_id"));
  const { error } = await ctx.supabase.from("agents").update({ archived_at: new Date().toISOString() }).eq("id", id).eq("org_id", ctx.org.id);
  if (error) throw new Error(friendlyDbError(error));
  revalidatePath("/agents");
}
