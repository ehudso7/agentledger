/** Display helpers. Money arrives from Postgres numeric as string or number. */

export function toNumber(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
}

export function formatUsd(v: unknown, opts: { precise?: boolean } = {}): string {
  const n = toNumber(v);
  const digits = opts.precise && Math.abs(n) < 1 ? 4 : 2;
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n);
}

export function formatInt(v: unknown): string {
  return new Intl.NumberFormat("en-US").format(Math.round(toNumber(v)));
}

export function formatUtc(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}
