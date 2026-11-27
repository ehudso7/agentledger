import type { Metadata } from "next";
import Link from "next/link";
import { Notice, PageHeader } from "@/components/app/page-header";
import { RealtimeRefresh } from "@/components/app/realtime-refresh";
import { SpendChart } from "@/components/app/spend-chart";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { requirePaidOrg } from "@/lib/context";
import { formatInt, formatUsd } from "@/lib/format";

export const metadata: Metadata = { title: "Dashboard" };
export const dynamic = "force-dynamic";

interface Summary {
  today_usd: number | string;
  month_usd: number | string;
  month_events: number | string;
  month_unpriced: number | string;
  by_agent: { agent_id: string; name: string; cost_usd: number | string; events: number | string; today_usd: number | string | null }[];
  by_model: { provider: string; model: string; cost_usd: number | string; events: number | string; input_tokens: number | string; output_tokens: number | string }[];
  daily: { day: string; cost_usd: number | string }[];
}

export default async function DashboardPage() {
  const ctx = await requirePaidOrg();
  const { data, error } = await ctx.supabase.rpc("dashboard_summary", { p_org: ctx.org.id, p_days: 30 });
  if (error || !data) throw new Error("Could not load the dashboard.");
  const s = data as Summary;

  return (
    <>
      <PageHeader title="Spend" description="UTC. Updates as calls are recorded.">
        <RealtimeRefresh orgId={ctx.org.id} />
      </PageHeader>
      {!ctx.org.onboardingCompletedAt && (
        <Notice>
          Finish setup to start tracking: <Link href="/onboarding" className="underline">create an agent, connect it and set a cap</Link>.
        </Notice>
      )}
      {Number(s.month_unpriced) > 0 && (
        <Notice kind="error">
          {formatInt(s.month_unpriced)} call(s) this month used a model with no price and are counted at $0. See <Link href="/logs" className="underline">logs</Link> and
          the price list on <Link href="/caps" className="underline">Caps</Link>.
        </Notice>
      )}

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium text-muted-foreground">Today</CardTitle>
          </CardHeader>
          <CardContent className="text-3xl font-semibold tabular-nums">{formatUsd(s.today_usd)}</CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium text-muted-foreground">This month</CardTitle>
          </CardHeader>
          <CardContent className="text-3xl font-semibold tabular-nums">{formatUsd(s.month_usd)}</CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium text-muted-foreground">Calls this month</CardTitle>
          </CardHeader>
          <CardContent className="text-3xl font-semibold tabular-nums">{formatInt(s.month_events)}</CardContent>
        </Card>
      </div>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>Daily spend, last 30 days</CardTitle>
        </CardHeader>
        <CardContent>
          <SpendChart data={s.daily} />
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>By agent, this month</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <THead>
                <TR>
                  <TH>Agent</TH>
                  <TH className="text-right">Today</TH>
                  <TH className="text-right">Month</TH>
                  <TH className="text-right">Calls</TH>
                </TR>
              </THead>
              <TBody>
                {s.by_agent.length === 0 && (
                  <TR>
                    <TD colSpan={4} className="text-muted-foreground">
                      No spend yet this month.
                    </TD>
                  </TR>
                )}
                {s.by_agent.map((a) => (
                  <TR key={a.agent_id}>
                    <TD>{a.name}</TD>
                    <TD className="text-right tabular-nums">{formatUsd(a.today_usd ?? 0)}</TD>
                    <TD className="text-right tabular-nums">{formatUsd(a.cost_usd)}</TD>
                    <TD className="text-right tabular-nums">{formatInt(a.events)}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>By model, this month</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <THead>
                <TR>
                  <TH>Model</TH>
                  <TH className="text-right">Tokens in / out</TH>
                  <TH className="text-right">Month</TH>
                </TR>
              </THead>
              <TBody>
                {s.by_model.length === 0 && (
                  <TR>
                    <TD colSpan={3} className="text-muted-foreground">
                      No spend yet this month.
                    </TD>
                  </TR>
                )}
                {s.by_model.map((m) => (
                  <TR key={`${m.provider}:${m.model}`}>
                    <TD>
                      <span className="text-muted-foreground">{m.provider}/</span>
                      {m.model}
                    </TD>
                    <TD className="text-right text-xs tabular-nums">
                      {formatInt(m.input_tokens)} / {formatInt(m.output_tokens)}
                    </TD>
                    <TD className="text-right tabular-nums">{formatUsd(m.cost_usd)}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
