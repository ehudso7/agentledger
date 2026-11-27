import Link from "next/link";
import { requireUser } from "@/lib/context";
import { switchOrg } from "./actions";

const NAV = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/agents", label: "Agents" },
  { href: "/caps", label: "Caps" },
  { href: "/logs", label: "Logs" },
  { href: "/team", label: "Team" },
  { href: "/settings", label: "Alerts" },
  { href: "/billing", label: "Billing" },
  { href: "/support", label: "Help" },
];

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const ctx = await requireUser();
  return (
    <div className="min-h-screen">
      <header className="border-b">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-4 px-4 py-3">
          <Link href="/dashboard" className="font-semibold">
            AgentLedger
          </Link>
          {ctx.org && (
            <nav className="flex flex-wrap gap-1 text-sm" aria-label="Main">
              {NAV.map((n) => (
                <Link key={n.href} href={n.href} className="rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground">
                  {n.label}
                </Link>
              ))}
            </nav>
          )}
          <div className="ml-auto flex items-center gap-3 text-sm">
            {ctx.orgs.length > 1 && ctx.org && (
              <form action={switchOrg} className="flex items-center gap-2">
                <label htmlFor="org_id" className="sr-only">
                  Organization
                </label>
                <select id="org_id" name="org_id" defaultValue={ctx.org.id} className="h-8 rounded-md border bg-background px-2 text-sm">
                  {ctx.orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
                <button type="submit" className="text-muted-foreground hover:text-foreground">
                  Switch
                </button>
              </form>
            )}
            {ctx.orgs.length === 1 && ctx.org && <span className="text-muted-foreground">{ctx.org.name}</span>}
            <span className="hidden text-muted-foreground sm:inline">{ctx.user.email}</span>
            <form action="/auth/signout" method="post">
              <button type="submit" className="text-muted-foreground hover:text-foreground">
                Sign out
              </button>
            </form>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8">{children}</main>
    </div>
  );
}
