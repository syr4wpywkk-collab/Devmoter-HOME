export type StatusTone = "success" | "neutral" | "warning" | "danger" | "muted";

export function StatusBadge({ tone, label, title }: { tone: StatusTone; label: string; title?: string }) {
  return (
    <span className={`dm-badge dm-badge--${tone}`} title={title}>
      <span className="dm-badge__dot" aria-hidden="true" />
      {label}
    </span>
  );
}
