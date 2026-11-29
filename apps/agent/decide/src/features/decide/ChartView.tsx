import { useEffect, useRef, useState } from "react";
import {
  ArcElement, BarController, BarElement, CategoryScale, Chart, DoughnutController, Filler, Legend, LinearScale, LineController,
  LineElement, PieController, PointElement, RadarController, RadialLinearScale, ScatterController, Tooltip,
} from "chart.js";
import type { ChartSpec } from "../../../../../../packages/visualization/src/index.ts";

Chart.register(ArcElement, BarController, BarElement, CategoryScale, DoughnutController, Filler, Legend, LinearScale, LineController, LineElement, PieController, PointElement, RadarController, RadialLinearScale, ScatterController, Tooltip);

/** Draws a ChartSpec on a detached canvas with a white background and returns it as a PNG data URL. */
export function chartToPng(spec: ChartSpec, width = 960, height = 540): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const config = structuredClone(spec.config) as any;
  config.options = { ...(config.options ?? {}), responsive: false, animation: false, devicePixelRatio: 1 };
  config.plugins = [...(config.plugins ?? []), { id: "white-bg", beforeDraw: (c: Chart) => { const ctx = c.ctx; ctx.save(); ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, c.width, c.height); ctx.restore(); } }];
  const chart = new Chart(canvas, config);
  try {
    return canvas.toDataURL("image/png");
  } finally {
    chart.destroy();
  }
}

/** Renders a ChartSpec locally on a canvas; the same numbers are available as a table. */
export function ChartView({ spec }: { spec: ChartSpec }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [showTable, setShowTable] = useState(false);
  useEffect(() => {
    if (!ref.current) return;
    const chart = new Chart(ref.current, structuredClone(spec.config) as never);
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
