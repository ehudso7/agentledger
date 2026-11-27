import Link from "next/link";
import { redirect } from "next/navigation";
import { buttonVariants } from "@/components/ui/button";
import { getContext } from "@/lib/context";

export default async function Home() {
  const ctx = await getContext();
  if (ctx.user) redirect("/dashboard");
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-8 px-6 py-16">
      <div className="space-y-4">
        <p className="text-sm font-medium text-muted-foreground">AgentLedger</p>
        <h1 className="text-4xl font-semibold tracking-tight">Hard spend caps for AI agents, and exactly where the money goes.</h1>
        <p className="text-lg text-muted-foreground">
          Put a daily or monthly dollar cap on each agent or on the whole organization. Every call to OpenAI, Claude or Grok is priced and attributed to
          an agent and a model in real time. When a cap is hit, the proxy returns HTTP 429 and you get a Slack or email alert.
        </p>
      </div>
      <ul className="grid gap-3 text-sm sm:grid-cols-3">
        <li className="rounded-lg border p-4">Drop-in proxy for the OpenAI, Anthropic and xAI SDKs, or send OpenTelemetry traces.</li>
        <li className="rounded-lg border p-4">Spend today, this month, by agent and by model, updating live.</li>
        <li className="rounded-lg border p-4">Last 100 calls with cost, plus CSV export for finance.</li>
      </ul>
      <div className="flex items-center gap-4">
        <Link href="/login" className={buttonVariants({ size: "lg" })}>
          Get started
        </Link>
        <span className="text-sm text-muted-foreground">$149 per month. Questions? The in-app assistant answers after you sign in.</span>
      </div>
    </main>
  );
}
