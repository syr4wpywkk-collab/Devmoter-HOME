import { barGeometry, radarGeometry, pointsAttribute } from "../../../packages/visualization/src/geometry.ts";

const SERIES = ["var(--accent)", "var(--chart-2)", "var(--chart-3)"];

export function ScoreBars({ data }: { data: { label: string; value: number; muted?: boolean }[] }) {
  const width = 420;
  const labelWidth = 150;
  const track = width - labelWidth - 48;
  const row = 28;
  const height = data.length * row;
  const bars = barGeometry(data.map((d) => ({ label: d.label, value: d.value })), width - 120, height, 100, 8);
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="総合スコア">
      {bars.map((b, i) => (
        <g key={b.label} transform={`translate(0 ${i * row})`}>
          <text x="0" y={row / 2 + 4} className="chart-label">{b.label}</text>
          <rect x={labelWidth} y="6" width={Math.max(1, (data[i].value / 100) * track)} height={row - 12} rx="2" fill={data[i].muted ? "var(--border-subtle)" : "var(--accent)"} />
          <text x={labelWidth + 4 + (data[i].value / 100) * track} y={row / 2 + 4} className="chart-value">{data[i].value.toFixed(1)}</text>
        </g>
      ))}
    </svg>
  );
}

export function Radar({ axes, series }: { axes: string[]; series: { name: string; values: number[] }[] }) {
  const size = 300;
  const geo = radarGeometry(axes, series, size, 5, 5);
  return (
    <figure className="radar">
      <svg className="chart" viewBox={`-170 -20 ${size + 340} ${size + 40}`} role="img" aria-label="評価軸ごとの比較">
        {geo.rings.map((ring, i) => <polygon key={i} points={pointsAttribute(ring)} className="chart-grid" />)}
        {geo.spokes.map((spoke) => ({ ...spoke, labelAt: { x: geo.center + (spoke.labelAt.x - geo.center) * 1.1, y: geo.center + (spoke.labelAt.y - geo.center) * 1.1 + 4 } })).map((axis) => (
          <g key={axis.label}>
            <line x1={geo.center} y1={geo.center} x2={axis.end.x} y2={axis.end.y} className="chart-grid" />
            <text x={axis.labelAt.x} y={axis.labelAt.y} textAnchor={axis.labelAt.x < geo.center - 4 ? "end" : axis.labelAt.x > geo.center + 4 ? "start" : "middle"} className="chart-label">{axis.label}</text>
          </g>
        ))}
        {geo.polygons.map((s, i) => <polygon key={s.name} points={pointsAttribute(s.points)} fill="none" stroke={SERIES[i % SERIES.length]} strokeWidth="2" strokeDasharray={i === 1 ? "6 3" : i === 2 ? "2 3" : undefined} />)}
      </svg>
      <figcaption>
        {series.map((s, i) => <span key={s.name} className="legend"><svg width="20" height="8" aria-hidden="true"><line x1="0" y1="4" x2="20" y2="4" stroke={SERIES[i % SERIES.length]} strokeWidth="2" strokeDasharray={i === 1 ? "6 3" : i === 2 ? "2 3" : undefined} /></svg>{s.name}</span>)}
      </figcaption>
    </figure>
  );
}
