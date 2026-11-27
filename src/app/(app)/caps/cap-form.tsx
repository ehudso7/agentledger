"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/input";
import { initialActionState } from "@/lib/action-state";
import { saveCap } from "./actions";

export function CapForm({ agents, submitLabel = "Save cap" }: { agents: { id: string; name: string }[]; submitLabel?: string }) {
  const [state, action, pending] = useActionState(saveCap, initialActionState);
  return (
    <form action={action} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr_auto] sm:items-end">
        <div className="space-y-1.5">
          <Label htmlFor="cap-scope">Applies to</Label>
          <Select id="cap-scope" name="scope" defaultValue={agents[0]?.id ?? "org"}>
            <option value="org">Whole organization</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                Agent: {a.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cap-period">Period (UTC)</Label>
          <Select id="cap-period" name="period" defaultValue="day">
            <option value="day">Daily</option>
            <option value="month">Monthly</option>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cap-limit">Limit (USD)</Label>
          <Input id="cap-limit" name="limit_usd" type="number" min="0.01" step="0.01" required placeholder="50.00" />
        </div>
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : submitLabel}
        </Button>
      </div>
      {state.error && <p className="text-sm text-destructive">{state.error}</p>}
      {state.message && <p className="text-sm">{state.message}</p>}
    </form>
  );
}
