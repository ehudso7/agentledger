import "server-only";
import { after } from "next/server";
import { deliverPendingAlerts } from "@/lib/alerts";
import { serverEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import { ledgerStore } from "@/lib/supabase/admin";

/** Shared wiring for route handlers: store, config, deferred alert delivery. */
export function runtime() {
  const env = serverEnv();
  const store = ledgerStore();
  const deliverAlerts = async () => {
    try {
      await deliverPendingAlerts({
        store,
        fetch,
        logger,
        appUrl: env.NEXT_PUBLIC_APP_URL,
        resendApiKey: env.RESEND_API_KEY,
        fromEmail: env.ALERT_FROM_EMAIL,
      });
    } catch (err) {
      // The cron job retries anything left in the outbox.
      logger.error("alert_delivery_error", { err });
    }
  };
  return { env, store, logger, deliverAlerts, defer: (task: () => Promise<void>) => after(task) };
}
