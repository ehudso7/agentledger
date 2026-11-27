import { NextResponse } from "next/server";
import { constantTimeEqual } from "@/lib/api-keys";
import { runtime } from "@/lib/server/runtime";

export const dynamic = "force-dynamic";

/**
 * Vercel Cron (see vercel.json) calls this with `Authorization: Bearer $CRON_SECRET`.
 * Releases reservations whose request never settled, prunes rate-limit
 * buckets and retries undelivered alerts.
 */
export async function GET(req: Request) {
  const rt = runtime();
  const secret = rt.env.CRON_SECRET;
  const auth = req.headers.get("authorization") ?? "";
  if (!secret || !constantTimeEqual(auth, `Bearer ${secret}`)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  try {
    const maintenance = await rt.store.runMaintenance();
    await rt.deliverAlerts();
    rt.logger.info("cron_maintenance", { ...maintenance, duration_ms: Date.now() - started });
    return NextResponse.json({ ok: true, ...maintenance });
  } catch (err) {
    rt.logger.error("cron_maintenance_failed", { err });
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
