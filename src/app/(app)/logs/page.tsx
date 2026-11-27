import type { Metadata } from "next";
import { PageHeader } from "@/components/app/page-header";
import { RealtimeRefresh } from "@/components/app/realtime-refresh";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { requirePaidOrg } from "@/lib/context";
import { formatInt, formatUsd, formatUtc } from "@/lib/format";

export const metadata: Metadata = { title: "Logs" };
export const dynamic = "force-dynamic";

interface EventRow {
  id: string;
  agent_id: string;
  source: string;
  provider: string;
  model: string;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  cost_usd: string | null;
  usage_estimated: boolean;
  status: string;
  occurred_at: string;
  trace_id: string | null;
}

export default async function LogsPage() {
  const ctx = await requirePaidOrg();
  const [{ data: events }, { data: agents }] = await Promise.all([
    ctx.supabase
      .from("usage_events")
      .select("id, agent_id, source, provider, model, input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens, cost_usd, usage_estimated, status, occurred_at, trace_id")
      .eq("org_id", ctx.org.id)
      .order("occurred_at", { ascending: false })
      .limit(100)
      .returns<EventRow[]>(),
    ctx.supabase.from("agents").select("id, name").eq("org_id", ctx.org.id).returns<{ id: string; name: string }[]>(),
  ]);
  const names = new Map((agents ?? []).map((a) => [a.id, a.name]));

  return (
    <>
      <PageHeader title="Logs" description="The last 100 model calls. Export covers up to 10,000 calls from the last 30 days.">
        <div className="flex items-center gap-3">
          <RealtimeRefresh orgId={ctx.org.id} />
          <a href="/api/logs/export?days=30" className={buttonVariants({ variant: "outline", size: "sm" })} download>
            Export CSV
          </a>
        </div>
      </PageHeader>
      <Card>
        <CardContent className="pt-5">
          <Table>
            <THead>
              <TR>
                <TH>Time (UTC)</TH>
                <TH>Agent</TH>
                <TH>Model</TH>
                <TH className="text-right">Input</TH>
                <TH className="text-right">Cached</TH>
                <TH className="text-right">Output</TH>
                <TH className="text-right">Cost</TH>
                <TH>Source</TH>
              </TR>
            </THead>
            <TBody>
              {(events ?? []).length === 0 && (
                <TR>
                  <TD colSpan={8} className="text-muted-foreground">
                    No calls recorded yet.
                  </TD>
                </TR>
              )}
              {(events ?? []).map((e) => (
                <TR key={e.id}>
                  <TD className="whitespace-nowrap text-xs">{formatUtc(e.occurred_at)}</TD>
                  <TD>{names.get(e.agent_id) ?? e.agent_id.slice(0, 8)}</TD>
                  <TD>
                    <span className="text-muted-foreground">{e.provider}/</span>
                    {e.model}
                    {e.status === "error" && (
                      <Badge variant="destructive" className="ml-2">
                        error
                      </Badge>
                    )}
                  </TD>
                  <TD className="text-right tabular-nums">{formatInt(e.input_tokens + e.cache_write_tokens + e.cache_write_1h_tokens)}</TD>
                  <TD className="text-right tabular-nums">{formatInt(e.cached_input_tokens)}</TD>
                  <TD className="text-right tabular-nums">{formatInt(e.output_tokens)}</TD>
                  <TD className="text-right tabular-nums">
                    {e.cost_usd === null ? <Badge variant="warning">unpriced</Badge> : formatUsd(e.cost_usd, { precise: true })}
                    {e.usage_estimated && (
                      <span className="ml-1 text-xs text-muted-foreground" title="The provider did not report usage (for example the client disconnected), so the reserved estimate was charged.">
                        est.
                      </span>
                    )}
                  </TD>
                  <TD className="text-xs">{e.source === "proxy" ? "proxy" : "OTel"}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </CardContent>
      </Card>
    </>
  );
}
