"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { friendlyDbError, type ActionState } from "@/lib/action-state";
import { requireAdminAction } from "@/lib/context";

const SLACK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+$/;

const schema = z.object({
  slack_webhook_url: z
    .string()
    .trim()
    .transform((v) => v || null)
    .refine((v) => v === null || SLACK.test(v), "Use a Slack incoming webhook URL (https://hooks.slack.com/services/…)."),
  alert_emails: z
    .string()
    .transform((v) =>
      v
        .split(/[\s,;]+/)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    )
    .pipe(z.array(z.email("One of the email addresses isn't valid.")).max(10, "Up to 10 email addresses.")),
});

export async function saveAlertSettings(_prev: ActionState, form: FormData): Promise<ActionState> {
  const ctx = await requireAdminAction();
  const parsed = schema.safeParse({ slack_webhook_url: form.get("slack_webhook_url") ?? "", alert_emails: form.get("alert_emails") ?? "" });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message };
  const { error } = await ctx.supabase
    .from("alert_settings")
    .upsert({ org_id: ctx.org.id, slack_webhook_url: parsed.data.slack_webhook_url, alert_emails: [...new Set(parsed.data.alert_emails)], updated_at: new Date().toISOString() });
  if (error) return { error: friendlyDbError(error) };
  revalidatePath("/settings");
  return { ok: true, message: "Alert settings saved." };
}

export async function sendTestAlert(_prev: ActionState): Promise<ActionState> {
  const ctx = await requireAdminAction();
  const { data, error } = await ctx.supabase.rpc("queue_test_alert", { p_org: ctx.org.id });
  if (error) return { error: friendlyDbError(error) };
  if (!data) return { message: "A test alert was already sent this minute." };
  // Delivery runs on the next cron tick (every 5 minutes) or the next spend event, whichever is first.
  const { runtime } = await import("@/lib/server/runtime");
  await runtime().deliverAlerts();
  return { ok: true, message: "Test alert sent to the configured channels." };
}
