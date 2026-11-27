import type { Metadata } from "next";
import { Notice, PageHeader } from "@/components/app/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isAdmin, requirePaidOrg } from "@/lib/context";
import { serverEnv } from "@/lib/env";
import { AlertSettingsForm } from "./forms";

export const metadata: Metadata = { title: "Alerts" };

export default async function SettingsPage() {
  const ctx = await requirePaidOrg();
  if (!isAdmin(ctx.org.role)) return <Notice>Only owners and admins can change alert settings.</Notice>;
  const { data } = await ctx.supabase
    .from("alert_settings")
    .select("slack_webhook_url, alert_emails")
    .eq("org_id", ctx.org.id)
    .maybeSingle<{ slack_webhook_url: string | null; alert_emails: string[] }>();
  const env = serverEnv();
  return (
    <>
      <PageHeader title="Alerts" description="Sent once per cap per period when the cap is reached or a request is refused." />
      <Card className="max-w-2xl">
        <CardHeader>
          <CardTitle>Where alerts go</CardTitle>
          <CardDescription>Alerts are queued and retried with backoff, so a Slack or email outage doesn&apos;t lose them.</CardDescription>
        </CardHeader>
        <CardContent>
          <AlertSettingsForm slack={data?.slack_webhook_url ?? ""} emails={data?.alert_emails ?? []} emailConfigured={Boolean(env.RESEND_API_KEY && env.ALERT_FROM_EMAIL)} />
        </CardContent>
      </Card>
    </>
  );
}
