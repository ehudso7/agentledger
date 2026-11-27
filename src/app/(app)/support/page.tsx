import type { Metadata } from "next";
import { PageHeader } from "@/components/app/page-header";
import { requireOrg } from "@/lib/context";
import { Concierge } from "./concierge";

export const metadata: Metadata = { title: "Help" };

export default async function SupportPage() {
  await requireOrg();
  return (
    <>
      <PageHeader title="Help" description="Ask the assistant. Billing changes, account security and data requests are passed to a person, who replies by email." />
      <Concierge />
    </>
  );
}
