/**
 * RFC 4180 CSV with spreadsheet formula-injection protection: a text cell
 * starting with = + - @ tab or CR is prefixed with a single quote, so opening
 * an export in Excel or Sheets never runs a formula an agent name smuggled in.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = typeof value === "string" ? value : String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(values: unknown[]): string {
  return values.map(csvCell).join(",") + "\r\n";
}
