import { useEffect, useRef, useState } from "react";
import {
  ArcElement, BarController, BarElement, CategoryScale, Chart, DoughnutController, Filler, Legend, LinearScale, LineController,
  LineElement, PieController, PointElement, RadarController, RadialLinearScale, ScatterController, Tooltip,
} from "chart.js";
import type { ChartSpec } from "../../../../../packages/visualization/src/index.ts";

Chart.register(ArcElement, BarController, BarElement, CategoryScale, DoughnutController, Filler, Legend, LinearScale, LineController, LineElement, PieController, PointElement, RadarController, RadialLinearScale, ScatterController, Tooltip);

/** Renders a ChartSpec locally on a canvas; the same numbers are available as a table. */
export function ChartView({ spec, onCanvas }: { spec: ChartSpec; onCanvas?: (c: HTMLCanvasElement | null) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [showTable, setShowTable] = useState(false);
  useEffect(() => {
    if (!ref.current) return;
    const chart = new Chart(ref.current, structuredClone(spec.config) as never);
    onCanvas?.(ref.current);
    return () => chart.destroy();
  }, [spec]);
  return (
    <figure className="chart">
      <figcaption>
        <strong>{spec.title}</strong>
        <span>{spec.description}</span>
      </figcaption>
      <div className="chart-canvas">
        <canvas ref={ref} role="img" aria-label={`${spec.title}. ${spec.description}`} />
      </div>
      <button type="button" className="link" onClick={() => setShowTable((v) => !v)} aria-expanded={showTable}>
        {showTable ? "表を閉じる" : "数値を表で見る"}
      </button>
      {showTable && (
        <table className="data">
          <thead>
            <tr>{spec.table.columns.map((c) => <th key={c} scope="col">{c}</th>)}</tr>
          </thead>
          <tbody>
            {spec.table.rows.map((r, i) => (
              <tr key={i}>{r.map((v, j) => (j === 0 ? <th key={j} scope="row">{v}</th> : <td key={j}>{v}</td>))}</tr>
            ))}
          </tbody>
        </table>
      )}
    </figure>
  );
}
