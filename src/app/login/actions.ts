"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { publicEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import { safeNextPath } from "@/lib/safe-redirect";
import { supabaseServer } from "@/lib/supabase/server";

export interface LoginState {
  status: "idle" | "sent" | "error";
  message?: string;
}

const schema = z.object({ email: z.email().max(254), next: z.string().max(500).optional() });

export async function sendMagicLink(_prev: LoginState, form: FormData): Promise<LoginState> {
  const parsed = schema.safeParse({ email: String(form.get("email") ?? "").trim().toLowerCase(), next: form.get("next") ?? undefined });
  if (!parsed.success) return { status: "error", message: "Enter a valid email address." };

  const env = publicEnv();
  const next = safeNextPath(parsed.data.next ?? null);
  const supabase = await supabaseServer();
  const { error } = await supabase.auth.signInWithOtp({
    email: parsed.data.email,
    options: { emailRedirectTo: `${env.NEXT_PUBLIC_APP_URL}/auth/callback?next=${encodeURIComponent(next)}`, shouldCreateUser: true },
  });
  if (error) {
    // Supabase rate-limits OTP emails per address and per IP; surface that plainly.
    logger.warn("magic_link_failed", { status: error.status, code: error.code, ip: (await headers()).get("x-forwarded-for")?.split(",")[0] });
    return { status: "error", message: error.status === 429 ? "Too many sign-in emails. Wait a minute and try again." : "Could not send the sign-in link. Try again." };
  }
  return { status: "sent", message: `Check ${parsed.data.email} for a sign-in link.` };
}
