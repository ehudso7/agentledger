import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { serverEnv } from "@/lib/env";
import { createLedgerStore } from "@/lib/ingest/store";

/**
 * Service-role client. Bypasses RLS: use only on the server, only for the
 * ledger RPCs, billing sync and alert delivery. Never pass it user input
 * without validation and never expose it to the browser.
 */
let admin: SupabaseClient | undefined;

export function supabaseAdmin(): SupabaseClient {
  if (admin) return admin;
  const env = serverEnv();
  admin = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { "x-client-info": "agentledger-server" } },
  });
  return admin;
}

/** Ledger store backed by the jsonb RPC functions. */
export function ledgerStore() {
  return createLedgerStore(async (fn, payload) => {
    const { data, error } = await supabaseAdmin().rpc(fn, { p: payload });
    if (error) throw new Error(`rpc ${fn} failed: ${error.code ?? ""} ${error.message}`);
    return data;
  });
}
