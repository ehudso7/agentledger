import { handleProxyRequest } from "@/lib/ingest/proxy-handler";
import { runtime } from "@/lib/server/runtime";

export const dynamic = "force-dynamic";
// Long generations stream for minutes; raise if your Vercel plan allows more.
export const maxDuration = 300;

export async function POST(req: Request, ctx: { params: Promise<{ provider: string; path: string[] }> }) {
  const { provider, path } = await ctx.params;
  const rt = runtime();
  return handleProxyRequest(req, provider, path, {
    store: rt.store,
    fetch,
    logger: rt.logger,
    defer: rt.defer,
    onAlertsMayBeQueued: rt.deliverAlerts,
    config: {
      defaultMaxOutputTokens: rt.env.PROXY_DEFAULT_MAX_OUTPUT_TOKENS,
      maxBodyBytes: rt.env.PROXY_MAX_BODY_BYTES,
      upstreamTimeoutMs: rt.env.PROXY_UPSTREAM_TIMEOUT_MS,
      reservationTtlSeconds: rt.env.PROXY_RESERVATION_TTL_SECONDS,
      rateLimitPerMinute: rt.env.RATE_LIMIT_PROXY_PER_MINUTE,
    },
  });
}
