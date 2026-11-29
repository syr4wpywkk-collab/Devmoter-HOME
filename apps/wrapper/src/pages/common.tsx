import type { ReactNode } from "react";

const STATUS_LABEL: Record<string, string> = {
  "awaiting-approval": "承認待ち", "needs-reapproval": "再承認が必要", approved: "承認済み・未ビルド", "build-failed": "ビルド失敗",
  stopped: "停止中", running: "起動中", quarantined: "隔離中"
};

export function StatusText({ status }: { status: string }) {
  return <span className={`status status-${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="page-header">
      <h1>{title}</h1>
      {children && <p className="lede">{children}</p>}
    </header>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function ErrorText({ error }: { error: { message: string; issues?: string[] } | null }) {
  if (!error) return null;
  return (
    <div className="error-block" role="alert">
      <p>{error.message}</p>
      {error.issues && error.issues.length > 0 && <ul>{error.issues.map((i) => <li key={i}>{i}</li>)}</ul>}
    </div>
  );
}

export function Yes({ value }: { value: boolean | null }) {
  return <span className={value ? "yes" : value === false ? "no" : "muted"}>{value ? "はい" : value === false ? "いいえ" : "不明"}</span>;
}
