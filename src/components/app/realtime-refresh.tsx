"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { supabaseBrowser } from "@/lib/supabase/browser";

/**
 * Re-renders the server page when new usage arrives for this org (Supabase
 * Realtime; RLS limits events to members). Refreshes are debounced so a
 * burst of calls causes one refresh.
 */
export function RealtimeRefresh({ orgId }: { orgId: string }) {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [live, setLive] = useState(false);

  useEffect(() => {
    const supabase = supabaseBrowser();
    const channel = supabase
      .channel(`usage:${orgId}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "usage_events", filter: `org_id=eq.${orgId}` }, () => {
        if (timer.current) return;
        timer.current = setTimeout(() => {
          timer.current = null;
          router.refresh();
        }, 2000);
      })
      .subscribe((status: string) => setLive(status === "SUBSCRIBED"));
    return () => {
      if (timer.current) clearTimeout(timer.current);
      void supabase.removeChannel(channel);
    };
  }, [orgId, router]);

  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
      <span className={`h-2 w-2 rounded-full ${live ? "bg-emerald-500" : "bg-muted-foreground/40"}`} />
      {live ? "Live" : "Connecting…"}
    </span>
  );
}
