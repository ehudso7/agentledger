"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { initialActionState } from "@/lib/action-state";
import { saveAlertSettings, sendTestAlert } from "./actions";

export function AlertSettingsForm({ slack, emails, emailConfigured }: { slack: string; emails: string[]; emailConfigured: boolean }) {
  const [state, action, pending] = useActionState(saveAlertSettings, initialActionState);
  const [testState, testAction, testPending] = useActionState(sendTestAlert, initialActionState);
  return (
    <div className="space-y-6">
      <form action={action} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="slack">Slack incoming webhook URL</Label>
          <Input id="slack" name="slack_webhook_url" type="url" defaultValue={slack} placeholder="https://hooks.slack.com/services/…" autoComplete="off" />
          <p className="text-xs text-muted-foreground">Create one in Slack under Apps → Incoming Webhooks, choosing the channel for alerts.</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="emails">Alert emails</Label>
          <Input id="emails" name="alert_emails" defaultValue={emails.join(", ")} placeholder="ops@company.com, finance@company.com" />
          {!emailConfigured && <p className="text-xs text-destructive">Email delivery isn&apos;t configured on this deployment (RESEND_API_KEY / ALERT_FROM_EMAIL).</p>}
        </div>
        {state.error && <p className="text-sm text-destructive">{state.error}</p>}
        {state.message && <p className="text-sm">{state.message}</p>}
        <Button type="submit" disabled={pending}>
          Save
        </Button>
      </form>
      <form action={testAction} className="space-y-2">
        <Button type="submit" variant="outline" disabled={testPending}>
          Send a test alert
        </Button>
        {testState.error && <p className="text-sm text-destructive">{testState.error}</p>}
        {testState.message && <p className="text-sm">{testState.message}</p>}
      </form>
    </div>
  );
}
