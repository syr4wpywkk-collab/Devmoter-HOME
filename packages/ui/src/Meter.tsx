/** Native <meter> so widths need no inline styles (CSP forbids style attributes). */
export function Meter({ value, label }: { value: number; label: string }) {
  return <meter className="dm-meter" min={0} max={100} low={70} high={90} optimum={0} value={value} aria-label={label} />;
}
