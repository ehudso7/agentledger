import { handleOtlpRequest } from "@/lib/ingest/otlp-handler";
import { runtime } from "@/lib/server/runtime";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const rt = runtime();
  return handleOtlpRequest(req, {
    store: rt.store,
    logger: rt.logger,
    defer: rt.defer,
    onAlertsMayBeQueued: rt.deliverAlerts,
    config: { maxBodyBytes: rt.env.OTLP_MAX_BODY_BYTES, rateLimitPerMinute: rt.env.RATE_LIMIT_OTLP_PER_MINUTE },
  });
}
