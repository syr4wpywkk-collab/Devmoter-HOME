import { useEffect, useState } from "react";
import { get } from "../api.ts";
import type { Shared } from "../App.tsx";
import type { Finding } from "../types.ts";
import { PageHeader, StatusText, Empty } from "./common.tsx";

interface SecurityData {
  mechanisms: { id: string; label: string; detail: string }[];
  sandbox: { bubblewrap: boolean; prlimit: boolean; reason: string };
  securityAgent: {
    configured: boolean; connected: boolean; version: string | null; reason: string; serviceCredentialConfigured: boolean;
    countermeasureGate: string; secretBroker: string; approval: string; audit: string;
  };
  apps: { id: string; name: string; status: string; quarantine: { reason: string } | null; findings: Finding[]; pendingEscalations: { kind: string; value: string }[] }[];
}

export function Security({ apps }: Shared) {
  const [data, setData] = useState<SecurityData | null>(null);
  useEffect(() => { get<SecurityData>("/api/security").then(setData); }, [apps]);
  if (!data) return <p aria-busy="true">読み込み中…</p>;
  const findings = data.apps.flatMap((a) => a.findings.filter((f) => f.severity !== "info").map((f) => ({ ...f, app: a })));
  return (
    <>
      <PageHeader title="セキュリティ">失敗時は止める方針です。サンドボックスが使えない、承認と一致しない、検査で問題が出た場合は、実行せずに理由を表示します。</PageHeader>
      <section className="section split">
        <div>
          <h2>状態</h2>
          <table className="kv"><tbody>
            <tr><th scope="row">サンドボックス</th><td>{data.sandbox.bubblewrap ? "bubblewrap 利用可能" : "利用不可（バックエンド付きアプリは起動しません）"}<div className="muted">{data.sandbox.reason}</div></td></tr>
            <tr><th scope="row">資源制限</th><td>{data.sandbox.prlimit ? "prlimit 利用可能" : "prlimit なし（時間・出力上限のみ）"}</td></tr>
            <tr><th scope="row">Security Agent</th><td>{!data.securityAgent.configured ? "未設定" : data.securityAgent.connected ? `接続済み${data.securityAgent.version ? `（${data.securityAgent.version}）` : ""}` : "設定済み・未接続"}<div className="muted">{data.securityAgent.reason}</div></td></tr>
            <tr><th scope="row">防御ゲート</th><td>{data.securityAgent.countermeasureGate}<div className="muted">設定時は変更・実行操作を service:wrapper として確認し、到達不能なら拒否します。肯定判断はキャッシュしません。</div></td></tr>
            <tr><th scope="row">Secret Broker</th><td>{data.securityAgent.secretBroker}<div className="muted">broker:lease 参照は lease の目的・宛先・操作に一致する場合だけ子プロセス環境へ渡します。値は Manifest・ログ・ブラウザに書きません。</div></td></tr>
            <tr><th scope="row">権限付き生成要求</th><td>未統合<div className="muted">{data.securityAgent.approval}</div></td></tr>
            <tr><th scope="row">監査連携</th><td>ローカル活動ログのみ<div className="muted">{data.securityAgent.audit}</div></td></tr>
            <tr><th scope="row">外部公開</th><td>無効（127.0.0.1 のみ。設定でも変更不可）</td></tr>
          </tbody></table>
          <h2>検出事項</h2>
          {findings.length === 0 ? <Empty>直近のビルドに警告・ブロックはありません。</Empty> : (
            <table><thead><tr><th scope="col">アプリ</th><th scope="col">重大度</th><th scope="col">内容</th></tr></thead>
              <tbody>{findings.map((f, i) => <tr key={i}><td><a href={`#/apps/${f.app.id}`}>{f.app.name}</a></td><td className={f.severity === "block" ? "no" : ""}>{f.severity === "block" ? "ブロック" : "警告"}</td><td>{f.message}{f.file && <span className="muted mono"> {f.file}</span>}</td></tr>)}</tbody>
            </table>
          )}
          <h2>アプリ</h2>
          <table><tbody>{data.apps.map((a) => <tr key={a.id}><td><a href={`#/apps/${a.id}`}>{a.name}</a></td><td><StatusText status={a.status} /></td><td>{a.quarantine?.reason ?? (a.pendingEscalations.length ? `再承認待ち: ${a.pendingEscalations.map((e) => e.value).join(", ")}` : "")}</td></tr>)}</tbody></table>
        </div>
        <div>
          <h2>仕組み</h2>
          <dl className="mechanisms">{data.mechanisms.map((m) => <div key={m.id}><dt>{m.label}</dt><dd>{m.detail}</dd></div>)}</dl>
        </div>
      </section>
    </>
  );
}
