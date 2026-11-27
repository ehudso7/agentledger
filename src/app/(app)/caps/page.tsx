import type { Metadata } from "next";
import { PageHeader } from "@/components/app/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { isAdmin, requirePaidOrg } from "@/lib/context";
import { formatUsd, formatUtc, toNumber } from "@/lib/format";
import { deleteCap, toggleCap } from "./actions";
import { CapForm } from "./cap-form";

export const metadata: Metadata = { title: "Caps" };

interface CapStatus {
  id: string;
  agent_id: string | null;
  agent_name: string | null;
  period: "day" | "month";
  limit_usd: number | string;
  enabled: boolean;
  spent_usd: number | string;
  reserved_usd: number | string;
  resets_at: string;
}
interface PriceRow {
  provider: string;
  model_id: string;
  min_prompt_tokens: number;
  input_usd_per_mtok: string;
  cached_input_usd_per_mtok: string | null;
  output_usd_per_mtok: string;
  verified: boolean;
  verified_on: string | null;
  notes: string | null;
}

export default async function CapsPage() {
  const ctx = await requirePaidOrg();
  const admin = isAdmin(ctx.org.role);
  const [{ data: capData }, { data: agents }, { data: prices }] = await Promise.all([
    ctx.supabase.rpc("cap_status", { p_org: ctx.org.id }),
    ctx.supabase.from("agents").select("id, name").eq("org_id", ctx.org.id).is("archived_at", null).order("name").returns<{ id: string; name: string }[]>(),
    ctx.supabase
      .from("model_prices")
      .select("provider, model_id, min_prompt_tokens, input_usd_per_mtok, cached_input_usd_per_mtok, output_usd_per_mtok, verified, verified_on, notes")
      .is("effective_to", null)
      .order("provider")
      .order("model_id")
      .order("min_prompt_tokens")
      .returns<PriceRow[]>(),
  ]);
  const caps = (capData ?? []) as CapStatus[];

  return (
    <>
      <PageHeader
        title="Spend caps"
        description="When a request would push spend past a cap, the proxy refuses it with HTTP 429 (cap_exceeded) and alerts fire. Periods reset at midnight UTC and on the 1st of the month UTC."
      />
      {admin && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>Set a cap</CardTitle>
            <CardDescription>One cap per agent (or organization) per period. Saving again updates the limit.</CardDescription>
          </CardHeader>
          <CardContent>
            <CapForm agents={agents ?? []} />
          </CardContent>
        </Card>
      )}
      <Card className="mb-8">
        <CardContent className="pt-5">
          <Table>
            <THead>
              <TR>
                <TH>Scope</TH>
                <TH>Period</TH>
                <TH className="text-right">Spent</TH>
                <TH className="text-right">In flight</TH>
                <TH className="text-right">Limit</TH>
                <TH>Used</TH>
                <TH>Resets</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {(caps ?? []).length === 0 && (
                <TR>
                  <TD colSpan={8} className="text-muted-foreground">
                    No caps yet. Without a cap, spend is tracked but never blocked.
                  </TD>
                </TR>
              )}
              {(caps ?? []).map((c) => {
                const pct = Math.min((toNumber(c.spent_usd) / Math.max(toNumber(c.limit_usd), 0.0001)) * 100, 100);
                return (
                  <TR key={c.id}>
                    <TD>{c.agent_id ? c.agent_name : <span className="font-medium">Organization</span>}</TD>
                    <TD>{c.period === "day" ? "Daily" : "Monthly"}</TD>
                    <TD className="text-right tabular-nums">{formatUsd(c.spent_usd, { precise: true })}</TD>
                    <TD className="text-right tabular-nums text-muted-foreground">{formatUsd(c.reserved_usd, { precise: true })}</TD>
                    <TD className="text-right tabular-nums">{formatUsd(c.limit_usd)}</TD>
                    <TD className="w-40">
                      <div className="flex items-center gap-2">
                        <div className="h-2 flex-1 rounded bg-muted" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
                          <div className={`h-2 rounded ${pct >= 100 ? "bg-destructive" : pct >= 80 ? "bg-amber-500" : "bg-chart"}`} style={{ width: `${pct}%` }} />
                        </div>
                        <span className="w-10 text-right text-xs tabular-nums">{Math.round(pct)}%</span>
                      </div>
                    </TD>
                    <TD className="text-xs">{formatUtc(c.resets_at)}</TD>
                    <TD className="text-right">
                      {!c.enabled && <Badge variant="secondary">paused</Badge>}
                      {admin && (
                        <div className="inline-flex gap-1">
                          <form action={toggleCap}>
                            <input type="hidden" name="cap_id" value={c.id} />
                            <input type="hidden" name="enabled" value={String(!c.enabled)} />
                            <Button type="submit" size="sm" variant="ghost">
                              {c.enabled ? "Pause" : "Resume"}
                            </Button>
                          </form>
                          <form action={deleteCap}>
                            <input type="hidden" name="cap_id" value={c.id} />
                            <Button type="submit" size="sm" variant="ghost">
                              Delete
                            </Button>
                          </form>
                        </div>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </CardContent>
      </Card>

      <h2 className="mb-2 text-lg font-semibold">Model prices</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        USD per 1M tokens, from each provider&apos;s published pricing. Models not listed are refused by the proxy (so caps stay enforceable) and show as unpriced
        in OTel data. Prices are edited in the database with <code>set_model_price</code>; past costs keep the price that applied at the time.
      </p>
      <Card>
        <CardContent className="pt-5">
          <Table>
            <THead>
              <TR>
                <TH>Provider</TH>
                <TH>Model</TH>
                <TH>Tier</TH>
                <TH className="text-right">Input</TH>
                <TH className="text-right">Cached input</TH>
                <TH className="text-right">Output</TH>
                <TH>Checked</TH>
              </TR>
            </THead>
            <TBody>
              {(prices ?? []).map((p) => (
                <TR key={`${p.provider}:${p.model_id}:${p.min_prompt_tokens}`}>
                  <TD>{p.provider}</TD>
                  <TD>
                    <code className="text-xs">{p.model_id}</code>
                  </TD>
                  <TD className="text-xs">{p.min_prompt_tokens > 0 ? `prompt ≥ ${p.min_prompt_tokens.toLocaleString("en-US")}` : "standard"}</TD>
                  <TD className="text-right tabular-nums">{formatUsd(p.input_usd_per_mtok, { precise: true })}</TD>
                  <TD className="text-right tabular-nums">{p.cached_input_usd_per_mtok ? formatUsd(p.cached_input_usd_per_mtok, { precise: true }) : "—"}</TD>
                  <TD className="text-right tabular-nums">{formatUsd(p.output_usd_per_mtok, { precise: true })}</TD>
                  <TD className="text-xs" title={p.notes ?? undefined}>
                    {p.verified_on}
                    {!p.verified && (
                      <Badge variant="warning" className="ml-2">
                        unverified
                      </Badge>
                    )}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </CardContent>
      </Card>
    </>
  );
}
