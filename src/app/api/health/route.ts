import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

/** Liveness plus a database round trip. Point uptime monitoring here. */
export async function GET() {
  const started = Date.now();
  try {
    const { error } = await supabaseAdmin().from("model_prices").select("id", { head: true, count: "exact" }).limit(1);
    if (error) throw new Error(error.message);
    return NextResponse.json({ ok: true, db_ms: Date.now() - started }, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    logger.error("health_check_failed", { err });
    return NextResponse.json({ ok: false }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
