import type { Metadata } from "next";
import { PageHeader } from "@/components/app/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { isAdmin, requireOrg } from "@/lib/context";
import { formatUtc } from "@/lib/format";
import { removeMember, revokeInvite } from "./actions";
import { InviteForm } from "./invite-form";

export const metadata: Metadata = { title: "Team" };

interface Member {
  user_id: string;
  email: string;
  role: string;
  joined_at: string;
}
interface Invite {
  id: string;
  email: string;
  role: string;
  expires_at: string;
}

export default async function TeamPage() {
  const ctx = await requireOrg();
  const admin = isAdmin(ctx.org.role);
  const { data: memberData } = await ctx.supabase.rpc("org_members", { p_org: ctx.org.id });
  const members = (memberData ?? []) as Member[];
  const { data: invites } = admin
    ? await ctx.supabase
        .from("invitations")
        .select("id, email, role, expires_at")
        .eq("org_id", ctx.org.id)
        .is("accepted_at", null)
        .is("revoked_at", null)
        .gt("expires_at", new Date().toISOString())
        .returns<Invite[]>()
    : { data: [] as Invite[] };

  return (
    <>
      <PageHeader title="Team" description="Owners and admins manage agents, caps, alerts and billing. Members can view everything except keys." />
      {admin && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>Invite a teammate</CardTitle>
            <CardDescription>They sign in with the invited email address, then open the link.</CardDescription>
          </CardHeader>
          <CardContent>
            <InviteForm />
          </CardContent>
        </Card>
      )}
      <Card className="mb-6">
        <CardContent className="pt-5">
          <Table>
            <THead>
              <TR>
                <TH>Member</TH>
                <TH>Role</TH>
                <TH>Joined</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {(members ?? []).map((m) => (
                <TR key={m.user_id}>
                  <TD>{m.email}</TD>
                  <TD>
                    <Badge variant={m.role === "member" ? "secondary" : "default"}>{m.role}</Badge>
                  </TD>
                  <TD className="text-xs">{formatUtc(m.joined_at)}</TD>
                  <TD className="text-right">
                    {admin && m.role !== "owner" && m.user_id !== ctx.user.id && (
                      <form action={removeMember}>
                        <input type="hidden" name="user_id" value={m.user_id} />
                        <Button type="submit" size="sm" variant="ghost">
                          Remove
                        </Button>
                      </form>
                    )}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </CardContent>
      </Card>
      {admin && (invites ?? []).length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Pending invites</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TBody>
                {(invites ?? []).map((i) => (
                  <TR key={i.id}>
                    <TD>{i.email}</TD>
                    <TD>{i.role}</TD>
                    <TD className="text-xs">expires {formatUtc(i.expires_at)}</TD>
                    <TD className="text-right">
                      <form action={revokeInvite}>
                        <input type="hidden" name="invite_id" value={i.id} />
                        <Button type="submit" size="sm" variant="ghost">
                          Revoke
                        </Button>
                      </form>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </>
  );
}
