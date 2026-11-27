"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { friendlyDbError, type ActionState } from "@/lib/action-state";
import { generateToken } from "@/lib/api-keys";
import { requireAdminAction } from "@/lib/context";
import { serverEnv } from "@/lib/env";

export interface InviteState extends ActionState {
  link?: string;
}

const inviteSchema = z.object({ email: z.email().max(254), role: z.enum(["admin", "member"]) });

export async function createInvite(_prev: InviteState, form: FormData): Promise<InviteState> {
  const ctx = await requireAdminAction();
  const parsed = inviteSchema.safeParse({ email: String(form.get("email") ?? "").trim().toLowerCase(), role: form.get("role") });
  if (!parsed.success) return { error: "Enter a valid email and role." };
  const { token, hash } = generateToken();
  const { error } = await ctx.supabase.from("invitations").insert({ org_id: ctx.org.id, email: parsed.data.email, role: parsed.data.role, token_hash: hash, invited_by: ctx.user.id });
  if (error) return { error: friendlyDbError(error) };
  revalidatePath("/team");
  return { ok: true, link: `${serverEnv().NEXT_PUBLIC_APP_URL}/invite/${token}` };
}

export async function revokeInvite(form: FormData): Promise<void> {
  const ctx = await requireAdminAction();
  const id = z.uuid().parse(form.get("invite_id"));
  const { error } = await ctx.supabase.from("invitations").update({ revoked_at: new Date().toISOString() }).eq("id", id).eq("org_id", ctx.org.id);
  if (error) throw new Error(friendlyDbError(error));
  revalidatePath("/team");
}

export async function removeMember(form: FormData): Promise<void> {
  const ctx = await requireAdminAction();
  const userId = z.uuid().parse(form.get("user_id"));
  const { error } = await ctx.supabase.from("memberships").delete().eq("org_id", ctx.org.id).eq("user_id", userId).neq("role", "owner");
  if (error) throw new Error(friendlyDbError(error));
  revalidatePath("/team");
}
