"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { friendlyDbError, type ActionState } from "@/lib/action-state";
import { ACTIVE_ORG_COOKIE, getContext } from "@/lib/context";

const schema = z.object({ name: z.string().trim().min(1, "Enter a name.").max(100) });

export async function createOrganization(_prev: ActionState, form: FormData): Promise<ActionState> {
  const ctx = await getContext();
  if (!ctx.user) return { error: "Sign in first." };
  const parsed = schema.safeParse({ name: form.get("name") });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message };
  const { data, error } = await ctx.supabase.rpc("create_organization", { p_name: parsed.data.name });
  if (error || typeof data !== "string") return { error: friendlyDbError(error) };
  (await cookies()).set(ACTIVE_ORG_COOKIE, data, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/" });
  redirect("/billing");
}
