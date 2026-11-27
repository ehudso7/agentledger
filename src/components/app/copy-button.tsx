"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? "Copied" : label}
    </Button>
  );
}

export function SecretOnce({ value }: { value: string }) {
  return (
    <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
      <p className="text-sm font-medium">Copy this key now. It won&apos;t be shown again.</p>
      <div className="flex items-center gap-2">
        <code className="block flex-1 overflow-x-auto rounded bg-background px-2 py-1 text-xs">{value}</code>
        <CopyButton value={value} />
      </div>
    </div>
  );
}
