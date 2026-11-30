import { useEffect, useState } from "react";
import { bytes, get, time } from "../api.ts";
import type { Shared } from "../App.tsx";
import type { Activity } from "../types.ts";
import { PageHeader, StatusText, Empty } from "./common.tsx";

interface OverviewData { apps: number; running: number; awaitingApproval: number; quarantined: number; failedBuilds: number; storage: { usedBytes: number; freeBytes: number }; recent: Activity[] }

export function Overview({ apps, host, go }: Shared) {
  const [data, setData] = useState<OverviewData | null>(null);
  useEffect(() => { get<OverviewData>("/api/overview").then(setData).catch(() => setData(null)); }, [apps]);
  const needs = apps.filter((a) => ["awaiting-approval", "needs-reapproval", "quarantined", "build-failed"].includes(a.status));
  return (
    <>
      <PageHeader title="概要">Web サービスや API を、この端末の中だけで動くアプリに変換します。生成物・データ・ビルドはすべてここに残り、外部公開はしません。</PageHeader>
      <dl className="stats">
        <div><dt>アプリ</dt><dd>{data?.apps ?? apps.length}</dd></div>
        <div><dt>起動中</dt><dd>{data?.running ?? 0}</dd></div>
        <div><dt>承認待ち</dt><dd>{data?.awaitingApproval ?? 0}</dd></div>
        <div><dt>隔離中</dt><dd>{data?.quarantined ?? 0}</dd></div>
        <div><dt>使用容量</dt><dd>{data ? bytes(data.storage.usedBytes) : "—"}</dd></div>
        <div><dt>空き容量</dt><dd>{data ? bytes(data.storage.freeBytes) : "—"}</dd></div>
      </dl>
      <section className="section">
        <h2>対応が必要</h2>
        {needs.length === 0 ? <Empty>対応が必要なアプリはありません。</Empty> : (
          <table>
            <thead><tr><th scope="col">アプリ</th><th scope="col">状態</th><th scope="col">内容</th></tr></thead>
            <tbody>{needs.map((a) => (
              <tr key={a.id}>
                <td><a href={`#/apps/${a.id}`}>{a.name}</a></td>
                <td><StatusText status={a.status} /></td>
                <td>{a.quarantine?.reason ?? a.lastBuildError ?? (a.status === "needs-reapproval" ? `追加された許可: ${a.pendingEscalations.map((e) => e.value).join("、")}` : "Manifest を確認して承認")}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      <section className="section split">
        <div>
          <h2>この端末</h2>
          <table className="kv"><tbody>
            <tr><th scope="row">OS / CPU</th><td>{host.os} / {host.arch}</td></tr>
            <tr><th scope="row">サンドボックス</th><td>{host.sandbox.bubblewrap ? "利用可能（bubblewrap）" : `利用不可: ${host.sandbox.reason}`}</td></tr>
            <tr><th scope="row">ビルド可能</th><td>{host.targets.filter((t) => t.buildable).map((t) => t.label).join("、") || "なし"}</td></tr>
            <tr><th scope="row">ソース出力のみ</th><td>{host.targets.filter((t) => !t.buildable && t.exportable).map((t) => t.label).join("、")}</td></tr>
          </tbody></table>
          <h2>プラットフォーム対応状況</h2>
          <table>
            <thead><tr><th scope="col">対象</th><th scope="col">プロジェクト出力</th><th scope="col">この端末でのビルド</th><th scope="col">正確な状態</th></tr></thead>
            <tbody>{host.targets.filter((t) => ["pwa", "tauri", "electron", "android", "ios"].includes(t.id)).map((t) => (
              <tr key={t.id}>
                <td>{t.label}</td>
                <td>{t.exportable ? "出力可" : "不可"}</td>
                <td>{t.id === "pwa" ? "コンパイル不要" : t.buildable ? "可能" : "未対応"}</td>
                <td className="muted">{t.reason}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <div>
          <h2>最近の操作</h2>
          {(data?.recent ?? []).length === 0 ? <Empty>まだ操作はありません。<button type="button" className="link" onClick={() => go("create")}>アプリを作成</button></Empty> : (
            <ol className="activity">{data!.recent.map((e, i) => <li key={i}><time>{time(e.at)}</time> <span className={`outcome-${e.outcome}`}>{e.kind}</span> {e.appId ?? ""} <span className="muted">{e.detail}</span></li>)}</ol>
          )}
        </div>
      </section>
    </>
  );
}
