import type { Logger } from "@/lib/logger";
import type { AlertStore, ClaimedAlert } from "@/lib/ingest/store";

/**
 * Delivers queued cap alerts to Slack (incoming webhook) and email (Resend
 * REST API). Alerts come from a transactional outbox, so a crash between
 * "cap reached" and "message sent" loses nothing: the row is retried with
 * backoff, and each channel is recorded once it succeeds so a retry does not
 * send it twice.
 */
export interface AlertDeps {
  store: AlertStore;
  fetch: typeof fetch;
  logger: Logger;
  appUrl: string;
  resendApiKey?: string;
  fromEmail?: string;
}

function usd(v: unknown): string {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : "$?";
}

/** Slack treats <, > and & as control characters; agent names are user input. */
export function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function alertText(alert: ClaimedAlert, appUrl: string): { subject: string; body: string } {
  const p = alert.payload;
  if (alert.kind === "test") {
    return {
      subject: `AgentLedger test alert for ${alert.org_name}`,
      body: `This is a test alert from AgentLedger for ${alert.org_name}. Cap alerts will arrive here.\n\nAlert settings: ${appUrl}/settings`,
    };
  }
  const period = p.period === "day" ? "daily" : "monthly";
  const scope = p.scope === "org" ? `organization-wide ${period}` : `${period} cap for agent "${String(p.agent_name ?? "unknown")}"`;
  const resets = typeof p.resets_at === "string" ? new Date(p.resets_at).toUTCString() : "the next period";
  const subject = `AgentLedger: ${p.scope === "org" ? "organization" : String(p.agent_name ?? "agent")} hit its ${period} cap (${usd(p.limit_usd)})`;
  const body = [
    `${alert.org_name}: the ${scope} of ${usd(p.limit_usd)} has been reached (spent ${usd(p.spent_usd)}).`,
    `Requests through the AgentLedger proxy in this scope are refused with HTTP 429 until ${resets}.`,
    `Raise or change the cap: ${appUrl}/caps`,
  ].join("\n");
  return { subject, body };
}

async function postJson(fetchImpl: typeof fetch, url: string, body: unknown, headers: Record<string, string> = {}): Promise<void> {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} responded ${res.status}`);
}

export async function deliverAlert(alert: ClaimedAlert, deps: AlertDeps): Promise<{ channels: string[]; errors: string[]; configured: string[] }> {
  const { subject, body } = alertText(alert, deps.appUrl);
  const sent = new Set(alert.channels_sent);
  const errors: string[] = [];
  const configured: string[] = [];

  if (alert.slack_webhook_url) {
    configured.push("slack");
    if (!sent.has("slack")) {
      try {
        await postJson(deps.fetch, alert.slack_webhook_url, { text: slackEscape(`${subject}\n${body}`) });
        sent.add("slack");
      } catch (err) {
        errors.push(`slack: ${(err as Error).message}`);
      }
    }
  }

  if (alert.alert_emails.length > 0) {
    if (!deps.resendApiKey || !deps.fromEmail) {
      errors.push("email: RESEND_API_KEY or ALERT_FROM_EMAIL is not set");
      configured.push("email");
    } else {
      configured.push("email");
      if (!sent.has("email")) {
        try {
          await postJson(
            deps.fetch,
            "https://api.resend.com/emails",
            { from: deps.fromEmail, to: alert.alert_emails, subject, text: body },
            { authorization: `Bearer ${deps.resendApiKey}`, "idempotency-key": `agentledger-alert-${alert.id}` },
          );
          sent.add("email");
        } catch (err) {
          errors.push(`email: ${(err as Error).message}`);
        }
      }
    }
  }
  return { channels: [...sent], errors, configured };
}

/** Claims due alerts and delivers them. Safe to run concurrently (rows are leased). */
export async function deliverPendingAlerts(deps: AlertDeps, limit = 25): Promise<{ delivered: number; failed: number }> {
  const alerts = await deps.store.claimAlerts(limit);
  let delivered = 0;
  let failed = 0;
  for (const alert of alerts) {
    const { channels, errors, configured } = await deliverAlert(alert, deps);
    const done = errors.length === 0 && configured.every((c) => channels.includes(c));
    await deps.store.completeAlert({ id: alert.id, channels_sent: channels, done, error: errors.join("; ") || undefined });
    if (done) delivered++;
    else {
      failed++;
      deps.logger.warn("alert_delivery_failed", { alert_id: alert.id, org_id: alert.org_id, attempts: alert.attempts, errors });
    }
  }
  return { delivered, failed };
}
