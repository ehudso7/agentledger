import { z } from "zod";

/**
 * Environment configuration, validated on first use (not at import time) so
 * `next build` works without production secrets present.
 */

const optionalString = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined));

const intFromEnv = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? fallback : Number(v)))
    .pipe(z.number().int().min(min).max(max));

const publicSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.url(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(20),
  NEXT_PUBLIC_APP_URL: z.url(),
});

const serverSchema = publicSchema.extend({
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  STRIPE_SECRET_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,
  STRIPE_PRICE_ID: optionalString,
  STRIPE_TRIAL_DAYS: intFromEnv(0, 0, 90),
  RESEND_API_KEY: optionalString,
  ALERT_FROM_EMAIL: optionalString,
  CRON_SECRET: optionalString,
  ANTHROPIC_API_KEY: optionalString,
  CONCIERGE_MODEL: z.string().trim().min(1).default("claude-opus-5-5"),
  PROXY_DEFAULT_MAX_OUTPUT_TOKENS: intFromEnv(4096, 1, 1_000_000),
  PROXY_MAX_BODY_BYTES: intFromEnv(10 * 1024 * 1024, 1024, 50 * 1024 * 1024),
  PROXY_UPSTREAM_TIMEOUT_MS: intFromEnv(600_000, 1_000, 900_000),
  PROXY_RESERVATION_TTL_SECONDS: intFromEnv(900, 60, 3600),
  RATE_LIMIT_PROXY_PER_MINUTE: intFromEnv(600, 1, 100_000),
  RATE_LIMIT_OTLP_PER_MINUTE: intFromEnv(120, 1, 100_000),
  OTLP_MAX_BODY_BYTES: intFromEnv(5 * 1024 * 1024, 1024, 50 * 1024 * 1024),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type PublicEnv = z.infer<typeof publicSchema>;
export type ServerEnv = z.infer<typeof serverSchema>;

let cachedServer: ServerEnv | undefined;

function format(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

/** Server-only configuration. Throws with every missing/invalid variable listed. */
export function serverEnv(): ServerEnv {
  if (cachedServer) return cachedServer;
  const parsed = serverSchema.safeParse(process.env);
  if (!parsed.success) throw new Error(`Invalid server environment: ${format(parsed.error)}`);
  cachedServer = parsed.data;
  return cachedServer;
}

/** Values safe to expose to the browser. Referenced explicitly so Next.js inlines them. */
export function publicEnv(): PublicEnv {
  const parsed = publicSchema.safeParse({
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  });
  if (!parsed.success) throw new Error(`Invalid public environment: ${format(parsed.error)}`);
  return parsed.data;
}

export function billingConfigured(env: ServerEnv = serverEnv()): boolean {
  return Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_ID && env.STRIPE_WEBHOOK_SECRET);
}

/** For tests only. */
export function resetEnvCacheForTests(): void {
  cachedServer = undefined;
}
