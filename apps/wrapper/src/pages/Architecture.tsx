import { useEffect, useState } from "react";
import { post, ApiError } from "../api.ts";
import type { Shared } from "../App.tsx";
import type { Proposal } from "../types.ts";
import { ScoreBars, Radar } from "../charts.tsx";
import { PageHeader, ErrorText, Yes } from "./common.tsx";

const DATABASE_OPTIONS = [
  ["auto", "自動"],
  ["none", "なし"],
  ["sqlite", "SQLite（導入済み）"],
  ["postgresql", "PostgreSQL（未導入）"],
  ["duckdb", "DuckDB（未導入）"],
  ["valkey", "Valkey（未導入）"]
] as const;

export function Architecture({ boot, apps }: Shared) {
  const [weights, setWeights] = useState<Record<string, number>>(boot.defaultWeights);
  const [url, setUrl] = useState("https://example.com/");
  const [apiSpecUrl, setApiSpecUrl] = useState("");
  const [requirements, setRequirements] = useState("");
  const [database, setDatabase] = useState("auto");
  const [frameAllowed, setFrameAllowed] = useState<"unknown" | "yes" | "no">("unknown");
  const [proposal, setProposal] = useState<Proposal | null>(apps[0]?.proposal ?? null);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      post<Proposal>("/api/architecture", {
        url: url || null, apiSpecUrl: apiSpecUrl || null, requirements, platforms: ["pwa", "tauri", "electron"], weights, database,
        frameAllowed: frameAllowed === "unknown" ? null : frameAllowed === "yes"
      }).then((p) => { setProposal(p); setError(null); }).catch((e: ApiError) => setError(e));
    }, 250);
    return () => clearTimeout(timer);
  }, [weights, url, apiSpecUrl, requirements, database, frameAllowed]);

  const labels = boot.criteria.map((c) => c.label);
  return (
    <>
      <PageHeader title="アーキテクチャ">評価軸の重みを変えると、出力形式の順位がその場で変わります。素点はこの端末内のルール、加重集計は共有 Decision Engine（weighted-sum）です。Jev / Decide の AI レビューは未接続です。</PageHeader>
      <section className="section split">
        <form className="form" onSubmit={(e) => e.preventDefault()}>
          <fieldset>
            <legend>入力</legend>
            <label className="field">URL<input type="url" value={url} onChange={(e) => setUrl(e.target.value)} /></label>
            <label className="field">API 仕様の URL<input type="url" value={apiSpecUrl} onChange={(e) => setApiSpecUrl(e.target.value)} /></label>
            <label className="field">要件<input value={requirements} onChange={(e) => setRequirements(e.target.value)} placeholder="例: ブックマーク" /></label>
            <label className="field">データベース<select value={database} onChange={(e) => setDatabase(e.target.value)}>{DATABASE_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
            <p className="hint">SQLite 以外は BASE 側エンジンの設計候補です。Wrapper 未導入のものは生成・承認できない旨を表示し、SQLite に置き換えません。</p>
            <label className="field">埋め込み可否<select value={frameAllowed} onChange={(e) => setFrameAllowed(e.target.value as typeof frameAllowed)}><option value="unknown">不明</option><option value="yes">許可</option><option value="no">禁止</option></select></label>
          </fieldset>
          <fieldset>
            <legend>評価軸の重み（0〜5）</legend>
            {boot.criteria.map((c) => (
              <label key={c.id} className="range">
                <span>{c.label}</span>
                <input type="range" min={0} max={5} step={1} value={weights[c.id]} onChange={(e) => setWeights({ ...weights, [c.id]: Number(e.target.value) })} />
                <output>{weights[c.id]}</output>
              </label>
            ))}
            <button type="button" className="link" onClick={() => setWeights(boot.defaultWeights)}>既定値に戻す</button>
          </fieldset>
        </form>
        <div>
          <ErrorText error={error} />
          {proposal && (
            <>
              <h2>推奨: {proposal.mode.mode}{!proposal.mode.implemented && "（この版では未実装）"}</h2>
              <ul>{proposal.mode.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
              <h3>総合スコア</h3>
              <ScoreBars data={proposal.runtimes.map((r) => ({ label: r.name, value: r.total, muted: !r.eligible }))} />
              {proposal.runtimes.filter((r) => !r.eligible).map((r) => <p key={r.id} className="muted">{r.name}: {r.ineligibleReason}</p>)}
              <h3>評価軸ごとの素点（1〜5）</h3>
              <p className="muted">重みは上の総合スコアに反映されます。この図は各形式の素点です。</p>
              <Radar axes={labels} series={proposal.runtimes.map((r) => ({ name: r.name, values: boot.criteria.map((c) => r.scores[c.id]) }))} />
              <table className="kv"><tbody>
                <tr><th scope="row">選択</th><td>{proposal.selected.join(" / ")}</td></tr>
                <tr><th scope="row">フロントエンド</th><td>{proposal.frontend}</td></tr>
                <tr><th scope="row">バックエンド</th><td>{proposal.backend.framework}<div className="muted">{proposal.backend.reason}</div></td></tr>
                <tr><th scope="row">データベース</th><td>{proposal.database.engine} <span className="muted">provider: {proposal.database.provider}</span><div className="muted">{proposal.database.reason}</div></td></tr>
                <tr><th scope="row">Decision Engine</th><td>{proposal.decisionEngine ? <><Yes value={proposal.decisionEngine.used} /> <span className="muted">{proposal.decisionEngine.package} / {proposal.decisionEngine.method}{!proposal.decisionEngine.used && "（重みがすべて 0 のため集計不能）"}</span></> : <span className="muted">未記録（旧バージョンの構成）</span>}</td></tr>
                <tr><th scope="row">Jev / Decide</th><td><Yes value={proposal.jev.available} /> <span className="muted">{proposal.jev.reason}</span></td></tr>
              </tbody></table>
              <h3>構成の検証</h3>
              <table>
                <thead><tr><th scope="col">要素</th><th scope="col">許可リスト</th><th scope="col">ライセンス</th><th scope="col">生成器</th><th scope="col">この端末でビルド</th></tr></thead>
                <tbody>{proposal.verification.checks.map((c) => (
                  <tr key={c.id}><td>{c.id}</td><td><Yes value={c.allowlisted} /></td><td>{c.license}{c.licenseNote && <div className="muted">{c.licenseNote}</div>}</td><td>{c.generator === "implemented" ? "導入済み" : c.generator === "export-only" ? "ソース出力" : "未導入"}</td><td><Yes value={c.buildableHere} /> <span className="muted">{c.buildNote}</span></td></tr>
                ))}</tbody>
              </table>
              <p className="muted">{proposal.disclaimer}</p>
            </>
          )}
        </div>
      </section>
    </>
  );
}
