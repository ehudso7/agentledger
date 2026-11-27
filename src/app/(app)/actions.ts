"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { ACTIVE_ORG_COOKIE, getContext } from "@/lib/context";

export async function switchOrg(form: FormData) {
  const id = z.uuid().safeParse(form.get("org_id"));
  const ctx = await getContext();
  if (!id.success || !ctx.orgs.some((o) => o.id === id.data)) redirect("/dashboard");
  (await cookies()).set(ACTIVE_ORG_COOKIE, id.data, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 60 * 60 * 24 * 365 });
  redirect("/dashboard");
}
