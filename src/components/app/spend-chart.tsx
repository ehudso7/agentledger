import { formatUsd, toNumber } from "@/lib/format";

/** Daily spend bar chart as plain SVG (no chart library needed). */
export function SpendChart({ data }: { data: { day: string; cost_usd: number | string }[] }) {
  const values = data.map((d) => toNumber(d.cost_usd));
  const max = Math.max(...values, 0.01);
  const width = 720;
  const height = 180;
  const pad = { top: 10, right: 8, bottom: 22, left: 48 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const barW = innerW / Math.max(data.length, 1);
  const total = values.reduce((a, b) => a + b, 0);

  return (
    <figure>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full" role="img" aria-label={`Daily spend for the last ${data.length} days, ${formatUsd(total)} in total`}>
        {[0, 0.5, 1].map((t) => {
          const y = pad.top + innerH * (1 - t);
          return (
            <g key={t}>
              <line x1={pad.left} x2={width - pad.right} y1={y} y2={y} className="stroke-border" strokeWidth={1} />
              <text x={pad.left - 6} y={y + 4} textAnchor="end" className="fill-muted-foreground text-[10px]">
                {formatUsd(max * t)}
              </text>
            </g>
          );
        })}
        {data.map((d, i) => {
          const v = values[i] ?? 0;
          const h = (v / max) * innerH;
          const x = pad.left + i * barW;
          return (
            <g key={d.day}>
              <rect x={x + barW * 0.15} y={pad.top + innerH - h} width={barW * 0.7} height={Math.max(h, v > 0 ? 1 : 0)} className="fill-chart" rx={2}>
                <title>{`${d.day}: ${formatUsd(v, { precise: true })}`}</title>
              </rect>
              {(i === 0 || i === data.length - 1 || i % 7 === 0) && (
                <text x={x + barW / 2} y={height - 6} textAnchor="middle" className="fill-muted-foreground text-[10px]">
                  {d.day.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
