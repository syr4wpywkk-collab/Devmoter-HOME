import { useEffect, useState } from "react";
import { bytes, get, post, request, time, ApiError, isHomeMounted } from "../api.ts";
import type { Shared } from "../App.tsx";
import type { AppView, Manifest } from "../types.ts";
import { PageHeader, StatusText, Empty, ErrorText } from "./common.tsx";

export function Applications(props: Shared) {
  const { apps, selected } = props;
  if (selected && apps.some((a) => a.id === selected)) return <AppDetail {...props} id={selected} />;
  return (
    <>
      <PageHeader title="アプリ一覧">生成したアプリの状態、ビルド、使用容量です。</PageHeader>
      {apps.length === 0 ? <Empty>まだアプリがありません。<a href="#/create">アプリを作成</a></Empty> : (
        <table>
          <thead><tr><th scope="col">名前</th><th scope="col">モード</th><th scope="col">状態</th><th scope="col">ビルド</th><th scope="col" className="num">ソース</th><th scope="col" className="num">データ</th><th scope="col">更新</th></tr></thead>
          <tbody>{apps.map((a) => (
            <tr key={a.id}>
              <td><a href={`#/apps/${a.id}`}>{a.name}</a> <span className="muted mono">{a.id}</span></td>
              <td>{a.proposal.mode.mode}</td>
              <td><StatusText status={a.status} /></td>
              <td className="mono">{a.currentBuild ?? "—"}</td>
              <td className="num">{bytes(a.sourceBytes)}</td>
              <td className="num">{bytes(a.dataBytes)}</td>
              <td>{time(a.updatedAt)}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </>
  );
}

function AppDetail({ id, refresh, go }: Shared & { id: string }) {
  const [app, setApp] = useState<AppView | null>(null);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<{ text: string; href?: string } | null>(null);
  const [confirm, setConfirm] = useState("");
  const [deleteData, setDeleteData] = useState(false);

  async function load() {
    const data = await get<{ app: AppView; manifest: Manifest }>(`/api/apps/${id}`);
    setApp(data.app);
    setManifest(data.manifest);
    setLogs(await get<string[]>(`/api/apps/${id}/logs`));
  }
  useEffect(() => { void load(); }, [id]);

  async function act(label: string, fn: () => Promise<unknown>, after?: (r: unknown) => void) {
    if (isHomeMounted()) return;
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const result = await fn();
      after?.(result);
      await refresh();
      await load();
    } catch (e) {
      setError(e as ApiError);
      await load().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  }

  if (!app || !manifest) return <p aria-busy="true">読み込み中…</p>;
  const approved = app.approvedHash === app.manifestHash;
  const running = app.status === "running";
  const quarantined = Boolean(app.quarantine);

  return (
    <>
      <p className="crumb"><a href="#/apps">アプリ一覧</a> / {app.name}</p>
      <PageHeader title={app.name}><StatusText status={app.status} /> {manifest.mode}、出力 {manifest.platforms.join(" / ")}</PageHeader>
      {app.quarantine && <div className="error-block" role="alert"><p>隔離中: {app.quarantine.reason}（{time(app.quarantine.at)}）。起動とビルドは止めています。</p></div>}
      <ErrorText error={error} />
      {notice && <p className="notice" role="status">{notice.text} {notice.href && <a href={notice.href} download>ダウンロード</a>}</p>}

      {isHomeMounted() ? <p className="muted">アプリの変更・起動・配布はホスト上のみ利用可能です。</p> : <div className="toolbar" aria-label="操作">
        {!approved && <button type="button" className="primary" disabled={!!busy || quarantined} onClick={() => act("approve", () => post(`/api/apps/${id}/approve`, { hash: app.manifestHash }))}>Manifest を承認</button>}
        <button type="button" className={approved && !app.currentBuild ? "primary" : ""} disabled={!!busy || !approved || quarantined} onClick={() => act("build", () => post(`/api/apps/${id}/build`))}>{busy === "build" ? "ビルド中…" : "ビルド"}</button>
        {running ? (
          <>
            <a className="button" href={app.running!.url} target="_blank" rel="noopener noreferrer">開く</a>
            <button type="button" disabled={!!busy} onClick={() => act("restart", () => post(`/api/apps/${id}/restart`))}>再起動</button>
            <button type="button" disabled={!!busy} onClick={() => act("stop", () => post(`/api/apps/${id}/stop`))}>停止</button>
          </>
        ) : (
          <button type="button" disabled={!!busy || !app.currentBuild || quarantined} onClick={() => act("start", () => post(`/api/apps/${id}/start`))}>起動</button>
        )}
        <button type="button" disabled={!!busy || !app.currentBuild} onClick={() => act("export", () => post(`/api/apps/${id}/export`), (r) => { const x = r as { name: string; bytes: number; files: number }; setNotice({ text: `ソースを書き出しました（${x.files} ファイル、${bytes(x.bytes)}）。`, href: `/api/exports/${x.name}` }); })}>ソース出力</button>
        <button type="button" disabled={!!busy} onClick={() => act("backup", () => post(`/api/apps/${id}/backup`), (r) => { const x = r as { name: string; bytes: number }; setNotice({ text: `バックアップを作りました（${bytes(x.bytes)}）。`, href: `/api/exports/${x.name}` }); })}>バックアップ</button>
        {manifest.platforms.includes("android") && <button type="button" disabled={!!busy || !app.currentBuild || quarantined} onClick={() => act("apk", () => post(`/api/apps/${id}/apk`), (r) => { const x = (r as { artifact: { name: string; bytes: number } }).artifact; setNotice({ text: `APK を作りました（${bytes(x.bytes)}）。`, href: `/api/exports/${x.name}` }); })}>{busy === "apk" ? "APK をビルド中…（数分かかります）" : "APK をビルド"}</button>}
        {manifest.platforms.includes("ios") && <button type="button" disabled={!!busy || !app.currentBuild || quarantined} onClick={() => act("ios", () => post(`/api/apps/${id}/ios`), (r) => { const x = (r as { artifact: { name: string; bytes: number } }).artifact; setNotice({ text: `iOS の Xcode プロジェクトを書き出しました（${bytes(x.bytes)}）。IPA は同梱の GitHub Actions / Codemagic / 自前 Mac の設定でビルドします。`, href: `/api/exports/${x.name}` }); })}>iOS プロジェクトを書き出す</button>}
        {quarantined
          ? <button type="button" disabled={!!busy} onClick={() => act("release", () => post(`/api/apps/${id}/release`))}>隔離を解除</button>
          : <button type="button" disabled={!!busy} onClick={() => act("quarantine", () => post(`/api/apps/${id}/quarantine`, { reason: "手動で隔離" }))}>隔離</button>}
      </div>}

      <section className="section">
        <h2>進行状況</h2>
        <ol className="workflow">{app.workflow.map((s) => <li key={s.id} className={`step-${s.status}`}><span className="step-label">{s.label}</span><span className="step-status">{stepText(s.status)}</span>{s.detail && <span className="muted">{s.detail}</span>}</li>)}</ol>
      </section>

      {app.pendingEscalations.length > 0 && (
        <section className="section">
          <h2>承認前に確認する変更</h2>
          <ul>{app.pendingEscalations.map((e) => <li key={e.kind + e.value}>{e.kind}: <span className="mono">{e.value}</span></li>)}</ul>
        </section>
      )}

      <section className="section split">
        <div>
          <h2>Manifest</h2>
          <table className="kv"><tbody>
            <tr><th scope="row">対象</th><td className="mono">{manifest.target.url ?? manifest.target.apiBaseUrl ?? "—"}</td></tr>
            <tr><th scope="row">バックエンド</th><td>{manifest.backend.framework}<div className="muted">{manifest.backend.reason}</div></td></tr>
            <tr><th scope="row">データベース</th><td>{manifest.database.engine}<div className="muted">{manifest.database.reason}</div></td></tr>
            <tr><th scope="row">権限</th><td>{manifest.permissions.join("、") || "なし"}</td></tr>
            <tr><th scope="row">許可オリジン</th><td className="mono">{manifest.network.allowedOrigins.join(" ") || "なし"}</td></tr>
            <tr><th scope="row">公開範囲</th><td>{manifest.network.exposure === "loopback" ? "この端末のみ（127.0.0.1）" : manifest.network.exposure}</td></tr>
            <tr><th scope="row">シークレット</th><td className="mono">{manifest.secrets.map((s) => s.ref).join(" ") || "なし"}</td></tr>
            <tr><th scope="row">API 操作</th><td>{manifest.target.operations.map((o) => o.id).join("、") || "—"}</td></tr>
            <tr><th scope="row">ハッシュ</th><td className="mono">{app.manifestHash.slice(0, 16)}… {approved ? "（承認済み）" : "（未承認）"}</td></tr>
          </tbody></table>
          {app.apiSkipped.length > 0 && <details><summary>生成しなかった API 操作（{app.apiSkipped.length}）</summary><ul>{app.apiSkipped.map((s) => <li key={s.method + s.path}><span className="mono">{s.method} {s.path}</span> — {s.reason}</li>)}</ul></details>}
          <details><summary>Manifest 全文</summary><pre className="code">{JSON.stringify(manifest, null, 2)}</pre></details>
        </div>
        <div>
          <h2>ビルド履歴</h2>
          {app.builds.length === 0 ? <Empty>まだビルドしていません。</Empty> : (
            <table>
              <thead><tr><th scope="col">ID</th><th scope="col">結果</th><th scope="col" className="num">ファイル</th><th scope="col"></th></tr></thead>
              <tbody>{app.builds.map((b) => (
                <tr key={b.id}>
                  <td className="mono">{b.id}{b.id === app.currentBuild && <span className="muted">（現在）</span>}</td>
                  <td className={b.ok ? "yes" : "no"}>{b.ok ? "成功" : "失敗"}</td>
                  <td className="num">{b.files}</td>
                  <td>{!isHomeMounted() && b.ok && b.id !== app.currentBuild && <button type="button" className="link" disabled={!!busy} onClick={() => act("rollback", () => post(`/api/apps/${id}/rollback`, { buildId: b.id }))}>この版に戻す</button>}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {app.builds[0] && <details open={!app.builds[0].ok}><summary>直近のビルドログ</summary><pre className="code">{app.builds[0].log.join("\n")}</pre></details>}
          {app.artifacts.length > 0 && (
            <>
              <h2>モバイル成果物</h2>
              <table>
                <thead><tr><th scope="col">種類</th><th scope="col">ファイル</th><th scope="col" className="num">サイズ</th><th scope="col">SHA-256</th><th scope="col">作成</th></tr></thead>
                <tbody>{app.artifacts.map((a) => (
                  <tr key={a.name}><td>{a.kind === "apk" ? "Android APK（debug）" : "iOS Xcode プロジェクト"}</td><td className="mono">{isHomeMounted() ? a.name : <a href={`/api/exports/${a.name}`} download>{a.name}</a>}</td><td className="num">{bytes(a.bytes)}</td><td className="mono" title={a.digest ?? "旧形式の記録"}>{a.digest ? `${a.digest.slice(0, 12)}…` : "—"}</td><td>{time(a.at)}</td></tr>
                ))}</tbody>
              </table>
            </>
          )}
          <h2>実行ログ</h2>
          {logs.length === 0 ? <Empty>ログはありません。</Empty> : <pre className="code">{logs.join("\n")}</pre>}
        </div>
      </section>

      {!isHomeMounted() && <section className="section danger">
        <h2>削除</h2>
        <p>アプリの削除とデータの削除は別です。データを残すと Wrapper のデータフォルダの <span className="mono">retained/</span> に移します。</p>
        <label className="check"><input type="checkbox" checked={deleteData} onChange={(e) => setDeleteData(e.target.checked)} /> データ（SQLite など）も削除する</label>
        <label className="field">確認のため <span className="mono">{id}</span> と入力<input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" /></label>
        <button type="button" className="destructive" disabled={confirm !== id || !!busy} onClick={() => act("delete", () => request("DELETE", `/api/apps/${id}`, { confirm, deleteData }), () => go("apps"))}>削除する</button>
      </section>}
    </>
  );
}

function stepText(status: string): string {
  return ({ done: "完了", skipped: "不要", failed: "失敗", pending: "未実行", blocked: "停止", attention: "注意（続行）" } as Record<string, string>)[status] ?? status;
}
