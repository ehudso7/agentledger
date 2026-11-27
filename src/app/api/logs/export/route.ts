import { NextResponse } from "next/server";
import { csvRow } from "@/lib/csv";
import { getContext } from "@/lib/context";

export const dynamic = "force-dynamic";

const MAX_ROWS = 10_000;
const PAGE = 1_000;

interface Row {
  occurred_at: string;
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
  http_status: number | null;
  duration_ms: number | null;
  trace_id: string | null;
  span_id: string | null;
}

/** CSV of the most recent usage (up to 10,000 rows, optional ?days=1..90), read as the user so RLS applies. */
export async function GET(req: Request) {
  const ctx = await getContext();
  if (!ctx.user || !ctx.org) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!ctx.subscribed) return NextResponse.json({ error: "subscription required" }, { status: 402 });

  const url = new URL(req.url);
  const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? "30") || 30, 1), 90);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const orgId = ctx.org.id;
  const supabase = ctx.supabase;

  const { data: agents } = await supabase.from("agents").select("id, name").eq("org_id", orgId);
  const names = new Map((agents ?? []).map((a: { id: string; name: string }) => [a.id, a.name]));

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(
        encoder.encode(
          csvRow([
            "occurred_at_utc", "agent", "agent_id", "source", "provider", "model", "input_tokens", "cached_input_tokens",
            "cache_write_tokens", "cache_write_1h_tokens", "output_tokens", "cost_usd", "cost_estimated", "status", "http_status",
            "duration_ms", "trace_id", "span_id",
          ]),
        ),
      );
      let written = 0;
      let cursor: string | null = null;
      while (written < MAX_ROWS) {
        let q = supabase
          .from("usage_events")
          .select("occurred_at, agent_id, source, provider, model, input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens, cost_usd, usage_estimated, status, http_status, duration_ms, trace_id, span_id")
          .eq("org_id", orgId)
          .gte("occurred_at", since)
          .order("occurred_at", { ascending: false })
          .limit(Math.min(PAGE, MAX_ROWS - written));
        if (cursor) q = q.lt("occurred_at", cursor);
        const { data, error } = await q.returns<Row[]>();
        if (error) {
          controller.error(new Error(error.message));
          return;
        }
        if (!data || data.length === 0) break;
        for (const r of data) {
          controller.enqueue(
            encoder.encode(
              csvRow([
                r.occurred_at, names.get(r.agent_id) ?? "", r.agent_id, r.source, r.provider, r.model, r.input_tokens, r.cached_input_tokens,
                r.cache_write_tokens, r.cache_write_1h_tokens, r.output_tokens, r.cost_usd ?? "", r.usage_estimated, r.status, r.http_status ?? "",
                r.duration_ms ?? "", r.trace_id ?? "", r.span_id ?? "",
              ]),
            ),
          );
        }
        written += data.length;
        cursor = data[data.length - 1]!.occurred_at;
        if (data.length < PAGE) break;
      }
      controller.close();
    },
  });

  const filename = `agentledger-usage-${new Date().toISOString().slice(0, 10)}.csv`;
  return new Response(stream, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    },
  });
}
