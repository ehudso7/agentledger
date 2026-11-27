"use client";

import { useActionState } from "react";
import { SecretOnce } from "@/components/app/copy-button";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { createAgent, createKey, type KeyState } from "./actions";

export function CreateAgentForm() {
  const [state, action, pending] = useActionState<KeyState, FormData>(createAgent, {});
  return (
    <form action={action} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[1fr_2fr_auto] sm:items-end">
        <div className="space-y-1.5">
          <Label htmlFor="agent-name">Name</Label>
          <Input id="agent-name" name="name" required maxLength={80} placeholder="support-bot" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="agent-description">Description (optional)</Label>
          <Input id="agent-description" name="description" maxLength={500} placeholder="Answers tier-1 tickets" />
        </div>
        <Button type="submit" disabled={pending}>
          {pending ? "Creating…" : "Create agent"}
        </Button>
      </div>
      {state.error && <p className="text-sm text-destructive">{state.error}</p>}
      {state.key && (
        <div className="space-y-1">
          <p className="text-sm">Agent &quot;{state.agentName}&quot; created.</p>
          <SecretOnce value={state.key} />
        </div>
      )}
    </form>
  );
}

export function NewKeyForm({ agentId }: { agentId: string }) {
  const [state, action, pending] = useActionState<KeyState, FormData>(createKey, {});
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="agent_id" value={agentId} />
      <div className="flex gap-2">
        <Input name="label" maxLength={80} placeholder="Key label (optional)" className="h-8 max-w-56" aria-label="Key label" />
        <Button type="submit" size="sm" variant="outline" disabled={pending}>
          New key
        </Button>
      </div>
      {state.error && <p className="text-sm text-destructive">{state.error}</p>}
      {state.key && <SecretOnce value={state.key} />}
    </form>
  );
}
