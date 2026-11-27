import type { Metadata } from "next";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireUser } from "@/lib/context";
import { CreateOrgForm } from "./form";

export const metadata: Metadata = { title: "New organization" };

export default async function NewOrgPage() {
  await requireUser();
  return (
    <Card className="mx-auto max-w-md">
      <CardHeader>
        <CardTitle>Create your organization</CardTitle>
        <CardDescription>Agents, caps and billing belong to an organization. You can invite your team next.</CardDescription>
      </CardHeader>
      <CardContent>
        <CreateOrgForm />
      </CardContent>
    </Card>
  );
}
