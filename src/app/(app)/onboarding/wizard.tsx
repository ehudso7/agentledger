"use client";

import { useActionState, useState } from "react";
import { CodeBlock } from "@/components/app/code-block";
import { SecretOnce } from "@/components/app/copy-button";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/input";
import { setupSnippets } from "@/lib/snippets";
import { CapForm } from "../caps/cap-form";
import { createFirstAgent, finishOnboarding, type OnboardingAgentState } from "./actions";

const PLACEHOLDER = "al_live_YOUR_AGENT_KEY";
const STEPS = ["Create an agent", "Connect it", "Set its first cap"];

export function OnboardingWizard({
  appUrl,
  existingAgents,
  hasCap,
}: {
  appUrl: string;
  existingAgents: { id: string; name: string }[];
  hasCap: boolean;
}) {
  const [state, action, pending] = useActionState<OnboardingAgentState, FormData>(createFirstAgent, {});
  const [step, setStep] = useState(existingAgents.length > 0 ? (hasCap ? 2 : 1) : 0);
  const [tab, setTab] = useState<"proxy" | "otel">("proxy");
  const agents = state.agentId ? [{ id: state.agentId, name: state.agentName ?? "agent" }, ...existingAgents] : existingAgents;
  const snippets = setupSnippets(appUrl, state.key ?? PLACEHOLDER);
  const current = state.agentId && step === 0 ? 1 : step;

  return (
    <div className="space-y-6">
      <ol className="flex flex-wrap gap-2 text-sm" aria-label="Setup steps">
        {STEPS.map((label, i) => (
          <li key={label} className={`rounded-full border px-3 py-1 ${i === current ? "border-primary font-medium" : i < current ? "text-muted-foreground line-through" : "text-muted-foreground"}`} aria-current={i === current ? "step" : undefined}>
            {i + 1}. {label}
          </li>
        ))}
      </ol>

      {current === 0 && (
        <Card>
          <CardHeader>
            <CardTitle>1. Create an agent</CardTitle>
            <CardDescription>Name it after the workflow or bot it runs. Spend is attributed to it.</CardDescription>
          </CardHeader>
          <CardContent>
            <form action={action} className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="ob-name">Agent name</Label>
                <Input id="ob-name" name="name" required maxLength={80} placeholder="support-bot" />
              </div>
              {state.error && <p className="text-sm text-destructive">{state.error}</p>}
              <Button type="submit" disabled={pending}>
                {pending ? "Creating…" : "Create agent and key"}
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      {current === 1 && (
        <Card>
          <CardHeader>
            <CardTitle>2. Send its traffic through AgentLedger</CardTitle>
            <CardDescription>
              The proxy enforces caps before each call. OpenTelemetry records spend after the fact (it counts toward caps and alerts but can&apos;t block a call that
              already ran).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {state.key ? (
              <SecretOnce value={state.key} />
            ) : (
              <p className="text-sm text-muted-foreground">Use the key you saved when the agent was created, or create a new one on the Agents page.</p>
            )}
            <div className="flex gap-2" role="tablist">
              <Button type="button" size="sm" variant={tab === "proxy" ? "default" : "outline"} onClick={() => setTab("proxy")} role="tab" aria-selected={tab === "proxy"}>
                Proxy (recommended)
              </Button>
              <Button type="button" size="sm" variant={tab === "otel" ? "default" : "outline"} onClick={() => setTab("otel")} role="tab" aria-selected={tab === "otel"}>
                OpenTelemetry
              </Button>
            </div>
            {tab === "proxy" ? (
              <div className="space-y-3">
                <CodeBlock title="OpenAI (TypeScript)" code={snippets.openaiTs} />
                <CodeBlock title="Claude (TypeScript)" code={snippets.anthropicTs} />
                <CodeBlock title="Grok (TypeScript)" code={snippets.xaiTs} />
                <CodeBlock title="Python" code={snippets.python} />
                <CodeBlock title="Test with curl" code={snippets.curl} />
              </div>
            ) : (
              <div className="space-y-3">
                <CodeBlock title="Exporter environment (SDKs with http/json)" code={snippets.otelEnv} />
                <CodeBlock title="OpenTelemetry Collector" code={snippets.otelCollector} />
                <p className="text-xs text-muted-foreground">
                  Spans need gen_ai.usage.input_tokens, gen_ai.usage.output_tokens and gen_ai.request.model (or gen_ai.response.model).
                </p>
              </div>
            )}
            <Button type="button" onClick={() => setStep(2)}>
              Next: set a cap
            </Button>
          </CardContent>
        </Card>
      )}

      {current === 2 && (
        <Card>
          <CardHeader>
            <CardTitle>3. Set its first cap</CardTitle>
            <CardDescription>A daily cap is a good start. When it&apos;s reached, the proxy returns HTTP 429 until midnight UTC.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <CapForm agents={agents} submitLabel="Set cap" />
            <form action={finishOnboarding}>
              <Button type="submit" variant={hasCap ? "default" : "outline"}>
                Finish and open the dashboard
              </Button>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
