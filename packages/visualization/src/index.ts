// Pure geometry for small SVG charts. Renderers (React, plain DOM) only map
// these numbers to elements, so the math is tested once here.

export interface BarDatum { label: string; value: number }
export interface BarGeometry { label: string; value: number; x: number; y: number; width: number; height: number }

export function barGeometry(data: readonly BarDatum[], width: number, height: number, max = Math.max(1, ...data.map((d) => d.value)), gap = 8): BarGeometry[] {
  if (data.length === 0) return [];
  const barWidth = Math.max(1, (width - gap * (data.length - 1)) / data.length);
  return data.map((d, i) => {
    const h = max > 0 ? (Math.max(0, Math.min(d.value, max)) / max) * height : 0;
    return { label: d.label, value: d.value, x: i * (barWidth + gap), y: height - h, width: barWidth, height: h };
  });
}

export interface Point { x: number; y: number }

export function polarPoint(cx: number, cy: number, radius: number, index: number, count: number): Point {
  const angle = -Math.PI / 2 + (2 * Math.PI * index) / count;
  return { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) };
}

/** One polygon per series; values are 0..max along `axes.length` spokes. */
export function radarGeometry(axes: readonly string[], series: readonly { name: string; values: readonly number[] }[], size: number, max: number, rings = 4) {
  const c = size / 2;
  const r = size / 2 - 4;
  const n = axes.length;
  const ring = Array.from({ length: rings }, (_, k) => {
    const rr = (r * (k + 1)) / rings;
    return axes.map((_, i) => polarPoint(c, c, rr, i, n));
  });
  const spokes = axes.map((label, i) => ({ label, end: polarPoint(c, c, r, i, n), labelAt: polarPoint(c, c, r + 2, i, n) }));
  const polygons = series.map((s) => ({
    name: s.name,
    points: axes.map((_, i) => polarPoint(c, c, (r * Math.max(0, Math.min(s.values[i] ?? 0, max))) / max, i, n))
  }));
  return { center: c, radius: r, rings: ring, spokes, polygons };
}

export function pointsAttribute(points: readonly Point[]): string {
  return points.map((p) => `${round(p.x)},${round(p.y)}`).join(" ");
}

export interface PieSlice { label: string; value: number; share: number; path: string; start: number; end: number }

/** SVG path data for each slice of a pie (donut when inner > 0). */
export function pieSlices(data: readonly BarDatum[], cx: number, cy: number, outer: number, inner = 0): PieSlice[] {
  const total = data.reduce((sum, d) => sum + Math.max(0, d.value), 0);
  if (total <= 0) return [];
  let angle = -Math.PI / 2;
  return data.map((d) => {
    const share = Math.max(0, d.value) / total;
    const start = angle;
    const end = angle + share * 2 * Math.PI;
    angle = end;
    return { label: d.label, value: d.value, share, start, end, path: arcPath(cx, cy, outer, inner, start, end) };
  });
}

function arcPath(cx: number, cy: number, outer: number, inner: number, start: number, end: number): string {
  // A full circle cannot be drawn with one arc; split it in two.
  if (end - start >= 2 * Math.PI - 1e-9) {
    const mid = start + Math.PI;
    return `${arcPath(cx, cy, outer, inner, start, mid)} ${arcPath(cx, cy, outer, inner, mid, end)}`;
  }
  const large = end - start > Math.PI ? 1 : 0;
  const p = (r: number, a: number) => `${round(cx + r * Math.cos(a))} ${round(cy + r * Math.sin(a))}`;
  if (inner <= 0) return `M ${round(cx)} ${round(cy)} L ${p(outer, start)} A ${outer} ${outer} 0 ${large} 1 ${p(outer, end)} Z`;
  return `M ${p(outer, start)} A ${outer} ${outer} 0 ${large} 1 ${p(outer, end)} L ${p(inner, end)} A ${inner} ${inner} 0 ${large} 0 ${p(inner, start)} Z`;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
