import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { friendlyDbError } from "@/lib/action-state";
import { hashSecret } from "@/lib/api-keys";
import { ACTIVE_ORG_COOKIE, getContext } from "@/lib/context";

export const metadata: Metadata = { title: "Join organization" };

async function accept(form: FormData) {
  "use server";
  const token = String(form.get("token") ?? "");
  const ctx = await getContext();
  if (!ctx.user) redirect(`/login?next=${encodeURIComponent(`/invite/${token}`)}`);
  const { data, error } = await ctx.supabase.rpc("accept_invitation", { p_token_hash: hashSecret(token) });
  if (error || typeof data !== "string") redirect(`/invite/${encodeURIComponent(token)}?error=${encodeURIComponent(friendlyDbError(error, "This invitation is invalid or has expired."))}`);
  (await cookies()).set(ACTIVE_ORG_COOKIE, data, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/" });
  redirect("/dashboard");
}

export default async function InvitePage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ error?: string }> }) {
  const { token } = await params;
  const { error } = await searchParams;
  const ctx = await getContext();
  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Join an AgentLedger organization</CardTitle>
          <CardDescription>
            {ctx.user ? `You're signed in as ${ctx.user.email}. The invite must be for this address.` : "Sign in with the email address the invite was sent to."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {error && <p className="text-sm text-destructive">{error}</p>}
          {ctx.user ? (
            <form action={accept}>
              <input type="hidden" name="token" value={token} />
              <button type="submit" className={buttonVariants({ className: "w-full" })}>
                Accept invitation
              </button>
            </form>
          ) : (
            <Link href={`/login?next=${encodeURIComponent(`/invite/${token}`)}`} className={buttonVariants({ className: "w-full" })}>
              Sign in to accept
            </Link>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
