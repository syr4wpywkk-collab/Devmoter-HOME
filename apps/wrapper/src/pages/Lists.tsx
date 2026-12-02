import { useEffect, useState } from "react";
import { bytes, get, time, isHomeMounted } from "../api.ts";
import type { Shared } from "../App.tsx";
import type { Activity } from "../types.ts";
import { PageHeader, Empty, StatusText } from "./common.tsx";

export function Planned({ title, phase, body }: { title: string; phase: string; body: string }) {
  return (<><PageHeader title={title}>{body}</PageHeader><p className="muted">{phase} で実装予定。この版では操作できません。</p></>);
}

export function Backend({ apps }: Shared) {
  return (
    <>
      <PageHeader title="バックエンド">ブックマークや API キーが必要なアプリだけに、ローカルの Node ゲートウェイを生成します。単純なラッパーにはバックエンドを作りません。Hono / FastAPI / Axum の生成は Phase 3 の予定です。</PageHeader>
      {apps.length === 0 ? <Empty>アプリがありません。</Empty> : (
        <table><thead><tr><th scope="col">アプリ</th><th scope="col">バックエンド</th><th scope="col">理由</th><th scope="col">実行方式</th></tr></thead>
          <tbody>{apps.map((a) => <tr key={a.id}><td><a href={`#/apps/${a.id}`}>{a.name}</a></td><td>{a.proposal.backend.framework}</td><td>{a.proposal.backend.reason}</td><td>{a.proposal.backend.framework === "none" ? "静的配信" : "bubblewrap 内で起動"}</td></tr>)}</tbody>
        </table>
      )}
    </>
  );
}

const DATABASE_ENGINE_STATUS = [
  { id: "sqlite", name: "SQLite", status: "導入済み", detail: "Wrapper ローカル。ブックマーク等のアプリ専用データだけに使用" },
  { id: "postgresql", name: "PostgreSQL", status: "未導入", detail: "BASE に存在。Wrapper の生成器とアプリ単位認可は未実装" },
  { id: "duckdb", name: "DuckDB", status: "未導入", detail: "BASE に存在。Wrapper の生成器とアプリ単位認可は未実装" },
  { id: "valkey", name: "Valkey", status: "未導入", detail: "BASE に存在。Wrapper の生成器とアプリ単位認可は未実装" }
] as const;

export function Databases({ apps }: Shared) {
  return (
    <>
      <PageHeader title="データベース">SQLite だけが生成済みです。PostgreSQL / DuckDB / Valkey は BASE に存在しますが Wrapper では未導入なので、選択しても SQLite に置き換えず、承認・生成できない状態として表示します。</PageHeader>
      <h2>エンジン状態</h2>
      <table><thead><tr><th scope="col">エンジン</th><th scope="col">Wrapper 状態</th><th scope="col">根拠</th></tr></thead>
        <tbody>{DATABASE_ENGINE_STATUS.map((engine) => <tr key={engine.id}><td>{engine.name}</td><td className={engine.status === "導入済み" ? "yes" : "no"}>{engine.status}</td><td>{engine.detail}</td></tr>)}</tbody>
      </table>
      <h2>アプリのデータ</h2>
      <p className="muted">SQLite のデータはアプリごとに別ファイルです。アプリを削除してもデータは指定しない限り残ります。</p>
      {apps.length === 0 ? <Empty>アプリがありません。</Empty> : (
        <table><thead><tr><th scope="col">アプリ</th><th scope="col">エンジン</th><th scope="col">理由</th><th scope="col" className="num">データ容量</th></tr></thead>
          <tbody>{apps.map((a) => <tr key={a.id}><td><a href={`#/apps/${a.id}`}>{a.name}</a></td><td>{a.proposal.database.engine}</td><td>{a.proposal.database.reason}</td><td className="num">{bytes(a.dataBytes)}</td></tr>)}</tbody>
        </table>
      )}
    </>
  );
}

export function Builds({ apps, boot }: Shared) {
  const rows = apps.flatMap((a) => a.builds.map((b) => ({ app: a, b }))).sort((x, y) => y.b.at.localeCompare(x.b.at));
  return (
    <>
      <PageHeader title="ビルド">ビルドは一時ディレクトリで検査し、成功したときだけ現在の版を置き換えます。失敗しても前の版は残ります。各アプリ最新 {boot.settings.maxBuildsKept} 件を保持します。</PageHeader>
      {rows.length === 0 ? <Empty>ビルドはまだありません。</Empty> : (
        <table><thead><tr><th scope="col">日時</th><th scope="col">アプリ</th><th scope="col">ID</th><th scope="col">結果</th><th scope="col" className="num">ファイル</th><th scope="col" className="num">サイズ</th></tr></thead>
          <tbody>{rows.map(({ app, b }) => <tr key={app.id + b.id}><td>{time(b.at)}</td><td><a href={`#/apps/${app.id}`}>{app.name}</a></td><td className="mono">{b.id}</td><td className={b.ok ? "yes" : "no"}>{b.ok ? "成功" : "失敗"}</td><td className="num">{b.files}</td><td className="num">{bytes(b.bytes)}</td></tr>)}</tbody>
        </table>
      )}
    </>
  );
}

export function Deployments({ apps, boot }: Shared) {
  return (
    <>
      <PageHeader title="デプロイ">ローカル専用です。生成アプリは 127.0.0.1 のポート {boot.settings.appPortRange[0]}〜{boot.settings.appPortRange[1]} で起動します。社内・インターネットへの公開は、この版では行いません。</PageHeader>
      {apps.length === 0 ? <Empty>アプリがありません。</Empty> : (
        <table><thead><tr><th scope="col">アプリ</th><th scope="col">状態</th><th scope="col">URL</th><th scope="col">方式</th><th scope="col">起動</th></tr></thead>
          <tbody>{apps.map((a) => <tr key={a.id}><td><a href={`#/apps/${a.id}`}>{a.name}</a></td><td><StatusText status={a.status} /></td><td className="mono">{a.running ? (isHomeMounted() ? "ホストでのみ開けます" : <a href={a.running.url} target="_blank" rel="noopener noreferrer">{a.running.url}</a>) : "—"}</td><td>{a.running?.kind === "sandboxed" ? "サンドボックス" : a.running ? "静的" : "—"}</td><td>{time(a.running?.startedAt)}</td></tr>)}</tbody>
        </table>
      )}
    </>
  );
}

export function ActivityPage() {
  const [items, setItems] = useState<Activity[]>([]);
  useEffect(() => { get<Activity[]>("/api/activity?limit=300").then(setItems); }, []);
  return (
    <>
      <PageHeader title="アクティビティ">作成・承認・ビルド・起動・拒否の記録です。シークレットらしき値は記録前に伏せます。</PageHeader>
      {items.length === 0 ? <Empty>記録はありません。</Empty> : (
        <table><thead><tr><th scope="col">日時</th><th scope="col">種類</th><th scope="col">アプリ</th><th scope="col">結果</th><th scope="col">内容</th></tr></thead>
          <tbody>{items.map((e, i) => <tr key={i}><td>{time(e.at)}</td><td className="mono">{e.kind}</td><td>{e.appId ?? "—"}</td><td className={`outcome-${e.outcome}`}>{({ ok: "成功", refused: "拒否", failed: "失敗" } as const)[e.outcome]}</td><td>{e.detail}</td></tr>)}</tbody>
        </table>
      )}
    </>
  );
}

export function Settings({ boot, host }: Shared) {
  const s = boot.settings;
  return (
    <>
      <PageHeader title="設定">設定は環境変数で変えます（DEVMOTER_WRAPPER_PORT / DEVMOTER_WRAPPER_DATA_DIR）。待ち受けアドレスはループバック以外を受け付けません。</PageHeader>
      <table className="kv"><tbody>
        <tr><th scope="row">待ち受け</th><td className="mono">{s.host}:{s.port}</td></tr>
        <tr><th scope="row">データ</th><td className="mono">{s.dataDir}</td></tr>
        <tr><th scope="row">アプリのポート</th><td className="mono">{s.appPortRange[0]}–{s.appPortRange[1]}</td></tr>
        <tr><th scope="row">保持するビルド</th><td>{s.maxBuildsKept}</td></tr>
        <tr><th scope="row">外部公開</th><td>{s.externalPublication}</td></tr>
        <tr><th scope="row">ツール</th><td>{Object.entries(host.tools).map(([k, v]) => `${k}: ${v ? "あり" : "なし"}`).join("、")}</td></tr>
        <tr><th scope="row">バージョン</th><td>{boot.version}</td></tr>
      </tbody></table>
    </>
  );
}
