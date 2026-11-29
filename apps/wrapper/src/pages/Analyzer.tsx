import { useState, type FormEvent } from "react";
import { post, ApiError } from "../api.ts";
import type { Analysis } from "../types.ts";
import { PageHeader, ErrorText, Yes } from "./common.tsx";

export function Analyzer() {
  const [report, setReport] = useState<Analysis | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    setBusy(true); setError(null);
    try { setReport(await post<Analysis>("/api/analyze", { url: f.get("url"), allowPrivateNetwork: f.get("private") === "on" })); }
    catch (e) { setError(e as ApiError); }
    finally { setBusy(false); }
  }
  return (
    <>
      <PageHeader title="サービス解析">ページの HTML とマニフェストを静的に読みます。JavaScript は実行せず、取得した内容はすべて信頼しないデータとして扱います。</PageHeader>
      <form className="form inline" onSubmit={submit}>
        <label className="field grow">URL<input name="url" type="url" required placeholder="https://example.com/" /></label>
        <label className="check"><input type="checkbox" name="private" /> 私設ネットワークを許可</label>
        <button type="submit" className="primary" disabled={busy}>{busy ? "解析中…" : "解析"}</button>
      </form>
      <ErrorText error={error} />
      {report && <AnalysisView report={report} />}
    </>
  );
}

export function AnalysisView({ report }: { report: Analysis }) {
  return (
    <section className="section split">
      <div>
        <h2>{report.title ?? report.requestedUrl}</h2>
        <table className="kv"><tbody>
          <tr><th scope="row">到達</th><td>{report.reachable ? `HTTP ${report.status}` : report.error}</td></tr>
          <tr><th scope="row">最終 URL</th><td className="mono">{report.finalUrl ?? "—"}</td></tr>
          <tr><th scope="row">説明</th><td>{report.description ?? "—"}</td></tr>
          <tr><th scope="row">レスポンシブ</th><td><Yes value={report.responsive} /></td></tr>
          <tr><th scope="row">PWA</th><td>{report.pwa.manifestUrl ? `${report.pwa.name ?? "名称なし"} · ${report.pwa.display ?? "—"} · アイコン ${report.pwa.iconCount}` : "マニフェストなし"}{report.pwa.serviceWorkerHint ? " · Service Worker あり" : ""}</td></tr>
          <tr><th scope="row">埋め込み</th><td><Yes value={report.frameEmbedding.allowed} /> <span className="muted">{report.frameEmbedding.reason}</span></td></tr>
          <tr><th scope="row">認証</th><td>{report.authHints.join("、") || "検出なし"}</td></tr>
          <tr><th scope="row">API の手がかり</th><td className="mono">{report.apiHints.join(" ") || "—"}</td></tr>
          <tr><th scope="row">ブラウザ機能</th><td>{report.browserFeatures.join("、") || "—"}</td></tr>
          <tr><th scope="row">外部通信先</th><td className="mono">{report.externalHosts.join(" ") || "なし"}</td></tr>
          <tr><th scope="row">利用規約</th><td className="mono">{report.termsLinks.join(" ") || "見つからず"}</td></tr>
        </tbody></table>
      </div>
      <div>
        <h2>ナビゲーション</h2>
        {report.navigationLinks.length ? <ul className="plain">{report.navigationLinks.map((l) => <li key={l.href}>{l.text} <span className="muted mono">{l.href}</span></li>)}</ul> : <p className="muted">検出なし</p>}
        <h2>解析の限界</h2>
        <ul>{report.limitations.map((l) => <li key={l}>{l}</li>)}</ul>
      </div>
    </section>
  );
}
