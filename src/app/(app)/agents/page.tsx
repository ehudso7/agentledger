import type { Metadata } from "next";
import { PageHeader } from "@/components/app/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { isAdmin, requirePaidOrg } from "@/lib/context";
import { formatUtc } from "@/lib/format";
import { archiveAgent, revokeKey } from "./actions";
import { CreateAgentForm, NewKeyForm } from "./forms";

export const metadata: Metadata = { title: "Agents" };

interface AgentRow {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
}
interface KeyRow {
  id: string;
  agent_id: string;
  key_prefix: string;
  label: string | null;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export default async function AgentsPage() {
  const ctx = await requirePaidOrg();
  const admin = isAdmin(ctx.org.role);
  const { data: agents } = await ctx.supabase
    .from("agents")
    .select("id, name, description, created_at")
    .eq("org_id", ctx.org.id)
    .is("archived_at", null)
    .order("created_at")
    .returns<AgentRow[]>();
  const { data: keys } = admin
    ? await ctx.supabase
        .from("agent_api_keys")
        .select("id, agent_id, key_prefix, label, created_at, revoked_at, last_used_at")
        .eq("org_id", ctx.org.id)
        .order("created_at", { ascending: false })
        .returns<KeyRow[]>()
    : { data: [] as KeyRow[] };

  return (
    <>
      <PageHeader title="Agents" description="Each agent gets its own key, so every dollar is attributed to it." />
      {admin && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>New agent</CardTitle>
            <CardDescription>A key is created with it. Use it as the x-agentledger-key header on the proxy or in your OTel exporter.</CardDescription>
          </CardHeader>
          <CardContent>
            <CreateAgentForm />
          </CardContent>
        </Card>
      )}
      <div className="space-y-4">
        {(agents ?? []).length === 0 && <p className="text-sm text-muted-foreground">No agents yet.</p>}
        {(agents ?? []).map((agent) => {
          const agentKeys = (keys ?? []).filter((k) => k.agent_id === agent.id);
          return (
            <Card key={agent.id}>
              <CardHeader className="flex-row items-start justify-between gap-4">
                <div className="space-y-1">
                  <CardTitle>{agent.name}</CardTitle>
                  {agent.description && <CardDescription>{agent.description}</CardDescription>}
                  <p className="text-xs text-muted-foreground">Agent ID {agent.id}</p>
                </div>
                {admin && (
                  <form action={archiveAgent}>
                    <input type="hidden" name="agent_id" value={agent.id} />
                    <Button type="submit" size="sm" variant="ghost" title="Archived agents' keys stop working immediately">
                      Archive
                    </Button>
                  </form>
                )}
              </CardHeader>
              {admin && (
                <CardContent className="space-y-3">
                  <Table>
                    <THead>
                      <TR>
                        <TH>Key</TH>
                        <TH>Label</TH>
                        <TH>Created</TH>
                        <TH>Last used</TH>
                        <TH />
                      </TR>
                    </THead>
                    <TBody>
                      {agentKeys.map((k) => (
                        <TR key={k.id}>
                          <TD>
                            <code className="text-xs">{k.key_prefix}…</code>
                          </TD>
                          <TD>{k.label ?? ""}</TD>
                          <TD className="text-xs">{formatUtc(k.created_at)}</TD>
                          <TD className="text-xs">{k.last_used_at ? formatUtc(k.last_used_at) : "never"}</TD>
                          <TD className="text-right">
                            {k.revoked_at ? (
                              <Badge variant="secondary">revoked</Badge>
                            ) : (
                              <form action={revokeKey}>
                                <input type="hidden" name="key_id" value={k.id} />
                                <Button type="submit" size="sm" variant="ghost">
                                  Revoke
                                </Button>
                              </form>
                            )}
                          </TD>
                        </TR>
                      ))}
                    </TBody>
                  </Table>
                  <NewKeyForm agentId={agent.id} />
                </CardContent>
              )}
            </Card>
          );
        })}
      </div>
    </>
  );
}
