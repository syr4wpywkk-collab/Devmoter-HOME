import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  analyze, compareScenarios, crossovers, DecisionValidationError, monteCarloWinShare, ordinalLevelValues, paretoFront, rankStability, uncertaintyBounds, validateProblem, weightSweep,
} from "../../../../../packages/decision-engine/src/index.ts";
import type { AnalysisResult, Criterion, DecisionProblem, MandatoryRule, NumericScale } from "../../../../../packages/decision-engine/src/index.ts";
import {
  choiceProbabilityPie, contributionStack, criterionBars, heatmap, radarProfiles, rawValueBar, sensitivityLine, totalScoreBar, tradeoffScatter, waterfall, weightsDonut,
} from "../../../../../packages/visualization/src/index.ts";
import type { ChartSpec } from "../../../../../packages/visualization/src/index.ts";
import { api, ApiError } from "./api.ts";
import type { Status } from "./api.ts";
import { ChartView } from "./ChartView.tsx";
import { MODES, newId, reducer, sampleDraft, totalsDiff } from "./state.ts";
import type { Draft } from "./state.ts";

const SECTIONS = [
  ["problem", "問題"], ["options", "選択肢"], ["criteria", "評価基準"], ["evidence", "根拠"], ["analysis", "分析"],
  ["sensitivity", "感度分析"], ["risks", "リスク"], ["conclusion", "結論"], ["record", "決定記録"],
] as const;
type SectionId = (typeof SECTIONS)[number][0];
const DRAFT_KEY = "devmoter.decide.draft";
const fmt = (n: number | null | undefined, d = 1) => (n === null || n === undefined || !Number.isFinite(n) ? "-" : n.toFixed(d));

function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (raw) return JSON.parse(raw) as Draft;
  } catch {
    /* corrupt draft: start fresh */
  }
  return sampleDraft();
}

function safeAnalyze(d: Draft): { result: AnalysisResult | null; issues: string[] } {
  const issues = validateProblem(d.problem);
  if (issues.length) return { result: null, issues };
  try {
    return { result: analyze(d.problem), issues: [] };
  } catch (e) {
    return { result: null, issues: e instanceof DecisionValidationError ? e.issues : [String(e)] };
  }
}

export function DecideApp() {
  const [draft, dispatch] = useReducer(reducer, undefined, loadDraft);
  const [section, setSection] = useState<SectionId>("problem");
  const [status, setStatus] = useState<Status | null>(null);
  const [offline, setOffline] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState("mock");
  const [model, setModel] = useState("mock-jev");
  const [chartId, setChartId] = useState("totals");
  const [focus, setFocus] = useState<string>("");
  const [jev, setJev] = useState<{ choice: any; diff: ReturnType<typeof totalsDiff>; runs: any[] } | null>(null);
  const [agentOut, setAgentOut] = useState<any>(null);
  const [history, setHistory] = useState<{ id: string; title: string; mode: string; updatedAt: string }[]>([]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)), [draft]);
  const refreshStatus = () =>
    api.status().then((s) => { setStatus(s); setOffline(null); }).catch((e: ApiError) => setOffline(e.message));
  useEffect(() => { refreshStatus(); api.history().then(setHistory).catch(() => {}); }, []);

  const { result, issues } = useMemo(() => safeAnalyze(draft), [draft]);
  const p = draft.problem;
  const focusId = p.criteria.some((c) => c.id === focus) ? focus : p.criteria[0]?.id ?? "";
  const extras = useMemo(() => {
    if (!result || !focusId) return null;
    const hasRanges = p.options.some((o) => p.criteria.some((c) => p.matrix[o.id]?.[c.id]?.range));
    try {
      return {
      sweep: weightSweep(p, focusId, 20),
      crossovers: crossovers(p, focusId),
      stability: rankStability(p, 0.05),
      bounds: hasRanges ? uncertaintyBounds(p) : null,
      winShare: hasRanges ? monteCarloWinShare(p, 300, 42) : null,
      scenarios: draft.scenarios.length ? compareScenarios(p, draft.scenarios) : [],
      };
    } catch {
      return null;
    }
  }, [result, focusId, draft.scenarios]);

  const name = (id: string | null | undefined) => p.options.find((o) => o.id === id)?.name ?? "-";
  const cname = (id: string) => p.criteria.find((c) => c.id === id)?.name ?? id;
  const costCriterion = p.criteria.find((c) => c.direction === "cost");

  const charts: ChartSpec[] = useMemo(() => {
    if (!result) return [];
    const list = [totalScoreBar(p, result), criterionBars(p, result), radarProfiles(p, result), contributionStack(p, result), weightsDonut(p, result)];
    if (result.ranking[0]) list.push(waterfall(p, result, result.ranking[0]));
    if (p.criteria.length >= 2) list.push(tradeoffScatter(p, result, p.criteria[0]!.id, p.criteria[1]!.id, paretoFront(result, p.criteria[0]!.id, p.criteria[1]!.id)));
    if (costCriterion) list.push(rawValueBar(p, costCriterion.id));
    if (jev?.choice) list.push(choiceProbabilityPie(jev.choice));
    return list;
  }, [result, jev]);
  const chart = charts.find((c) => c.id === chartId) ?? charts[0];

  async function runJev() {
    if (!result) return;
    setBusy(true);
    setNotice(null);
    try {
      const before = Object.fromEntries(result.results.map((r) => [r.optionId, r.total]));
      const sent = p.matrix;
      const out = await api.evaluate({ problem: p, statement: draft.statement, evidence: draft.evidence, provider, model });
      for (const [optionId, row] of Object.entries(out.problem.matrix as DecisionProblem["matrix"]))
        for (const [criterionId, cell] of Object.entries(row))
          if (cell && JSON.stringify(cell) !== JSON.stringify(sent[optionId]?.[criterionId])) dispatch({ type: "setCell", optionId, criterionId, patch: cell });
      const after = Object.fromEntries(out.after.result.results.map((r: any) => [r.optionId, r.total]));
      setJev({ choice: out.choice, diff: totalsDiff(before, after), runs: out.runs });
      setNotice(`Jev 評価 ${out.runs.length} 件（キャッシュ ${out.runs.filter((r: any) => r.cached).length} 件）を反映しました。`);
      refreshStatus();
    } catch (e) {
      setNotice(`Jev 評価を中止しました: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function runAgent() {
    try {
      const candidates = p.options.map((o) => ({ id: o.id, name: o.name, description: o.description, risk: draft.agent[o.id]?.risk ?? "low", privileged: draft.agent[o.id]?.privileged ?? false, fit: result?.results.find((r) => r.optionId === o.id)?.total ?? 0, estimatedCostUsd: costCriterion ? p.matrix[o.id]?.[costCriterion.id]?.value ?? 0 : 0 }));
      setAgentOut(await api.agent({ task: draft.statement, candidates }));
    } catch (e) {
      setNotice((e as Error).message);
    }
  }

  async function save() {
    if (!result) return;
    const record = {
      title: draft.title, mode: draft.mode, statement: draft.statement, problem: p, evidence: draft.evidence,
      finalDecision: draft.finalDecision ?? null, outcome: draft.outcome ?? null, agent: draft.agent, scenarios: draft.scenarios, chartData: chart ? { id: chart.id, table: chart.table } : undefined,
      analyses: [{ at: new Date().toISOString(), method: "weighted-sum v1", weights: result.weights, ranking: result.ranking, totals: Object.fromEntries(result.results.map((r) => [r.optionId, r.total])), recommended: result.recommended, result }],
      evaluations: jev?.runs ?? [],
    };
    try {
      if (draft.id) {
        const existing = await api.load(draft.id);
        await api.save(draft.id, { ...record, analyses: [...(existing.analyses ?? []), ...record.analyses], evaluations: [...(existing.evaluations ?? []), ...record.evaluations] });
      } else {
        const created = await api.create(record);
        dispatch({ type: "meta", patch: { id: created.id } });
      }
      setNotice("決定記録を保存しました。");
      api.history().then(setHistory).catch(() => {});
    } catch (e) {
      setNotice(`保存できませんでした（下書きはこのブラウザに残っています）: ${(e as Error).message}`);
    }
  }

  async function openRecord(id: string) {
    const rec = await api.load(id);
    dispatch({ type: "load", draft: { id: rec.id, title: rec.title, statement: rec.statement, mode: rec.mode, problem: rec.problem, evidence: rec.evidence ?? [], agent: rec.agent ?? {}, scenarios: rec.scenarios ?? [], finalDecision: rec.finalDecision, outcome: rec.outcome } });
    setJev(null);
    setSection("conclusion");
  }

  async function download(format: string) {
    if (format === "png") {
      const url = canvasRef.current?.toDataURL("image/png");
      if (!url) return setNotice("分析セクションでグラフを表示してから書き出してください。");
      return Object.assign(document.createElement("a"), { href: url, download: `${chart?.id ?? "chart"}.png` }).click();
    }
    if (!draft.id) return setNotice("先に決定記録を保存してください。");
    const url = await api.exportUrl(draft.id, format);
    Object.assign(document.createElement("a"), { href: url, download: `decision.${format}` }).click();
    URL.revokeObjectURL(url);
  }

  const selectedProvider = status?.providers.find((x) => x.id === provider);
  const mode = MODES.find((m) => m.id === draft.mode)!;

  return (
    <div className="decide">
      <header className="bar">
        <h1>Decide</h1>
        <label className="field inline">
          <span>モード</span>
          <select value={draft.mode} onChange={(e) => dispatch({ type: "meta", patch: { mode: e.target.value as Draft["mode"] } })}>
            {MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </label>
        <p className="hint">{mode.hint}</p>
        {status && (
          <p className="usage" aria-label="Jev 利用状況">
            今月 ${fmt(status.usage.monthSpentUsd, 4)} / ${fmt(status.usage.monthlyBudgetUsd, 2)}
            {status.usage.costIncludesEstimates ? "（推定を含む）" : ""} · {status.usage.monthRequests} 件
          </p>
        )}
      </header>
      {offline && <p className="banner warn" role="status">{offline}</p>}
      {notice && <p className="banner" role="status">{notice}</p>}

      <nav className="sections" aria-label="Decision Canvas">
        {SECTIONS.map(([id, label]) => (
          <button key={id} type="button" aria-current={section === id ? "page" : undefined} onClick={() => setSection(id)}>{label}</button>
        ))}
      </nav>

      <main className="canvas">
        {section === "problem" && (
          <section aria-labelledby="h-problem">
            <h2 id="h-problem">問題</h2>
            <label className="field"><span>タイトル</span><input value={draft.title} onChange={(e) => dispatch({ type: "meta", patch: { title: e.target.value } })} /></label>
            <label className="field"><span>何を決めたいか・目的・制約</span><textarea rows={5} value={draft.statement} onChange={(e) => dispatch({ type: "meta", patch: { statement: e.target.value } })} /></label>
            <div className="row">
              <button type="button" onClick={() => { dispatch({ type: "load", draft: sampleDraft() }); setJev(null); }}>サンプルで始める</button>
              <button type="button" onClick={() => { dispatch({ type: "load", draft: { ...sampleDraft(), title: "", statement: "", problem: { options: [], criteria: [], matrix: {} } } }); setJev(null); }}>白紙から始める</button>
            </div>
          </section>
        )}

        {section === "options" && (
          <section aria-labelledby="h-options">
            <h2 id="h-options">選択肢</h2>
            <ul className="list">
              {p.options.map((o) => (
                <li key={o.id} className="item">
                  <input aria-label="選択肢名" value={o.name} onChange={(e) => dispatch({ type: "updateOption", id: o.id, patch: { name: e.target.value } })} />
                  <input aria-label="説明" placeholder="説明（任意）" value={o.description ?? ""} onChange={(e) => dispatch({ type: "updateOption", id: o.id, patch: { description: e.target.value } })} />
                  {draft.mode === "agent" && (
                    <>
                      <select aria-label="リスク" value={draft.agent[o.id]?.risk ?? "low"} onChange={(e) => dispatch({ type: "setAgent", optionId: o.id, meta: { privileged: draft.agent[o.id]?.privileged ?? false, risk: e.target.value as never } })}>
                        <option value="low">低リスク</option><option value="medium">中リスク</option><option value="high">高リスク</option><option value="irreversible">不可逆</option>
                      </select>
                      <label className="check"><input type="checkbox" checked={draft.agent[o.id]?.privileged ?? false} onChange={(e) => dispatch({ type: "setAgent", optionId: o.id, meta: { risk: draft.agent[o.id]?.risk ?? "low", privileged: e.target.checked } })} />権限操作</label>
                    </>
                  )}
                  <button type="button" className="danger" onClick={() => dispatch({ type: "removeOption", id: o.id })} aria-label={`${o.name} を削除`}>削除</button>
                </li>
              ))}
            </ul>
            <button type="button" onClick={() => dispatch({ type: "addOption" })}>選択肢を追加</button>
            <Matrix draft={draft} dispatch={dispatch} />
          </section>
        )}

        {section === "criteria" && (
          <section aria-labelledby="h-criteria">
            <h2 id="h-criteria">評価基準と重み</h2>
            <p className="hint">重みを動かすと順位はこのブラウザ内で即時に再計算されます（Jev は呼びません）。</p>
            {p.criteria.map((c) => <CriterionEditor key={c.id} c={c} weight={result?.weights[c.id]} dispatch={dispatch} />)}
            <button type="button" onClick={() => dispatch({ type: "addCriterion" })}>基準を追加</button>
            <fieldset className="group">
              <legend>予算上限</legend>
              <select aria-label="予算の基準" value={p.budget?.criterionId ?? ""} onChange={(e) => dispatch({ type: "setBudget", budget: e.target.value ? { criterionId: e.target.value, limit: p.budget?.limit ?? 0 } : undefined })}>
                <option value="">なし</option>
                {p.criteria.filter((c) => c.scale.kind === "numeric").map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              {p.budget && <input type="number" aria-label="予算上限" value={p.budget.limit} onChange={(e) => dispatch({ type: "setBudget", budget: { ...p.budget!, limit: Number(e.target.value) } })} />}
            </fieldset>
          </section>
        )}

        {section === "evidence" && <EvidenceSection draft={draft} dispatch={dispatch} />}

        {section === "analysis" && (
          <section aria-labelledby="h-analysis">
            <h2 id="h-analysis">分析</h2>
            {!result ? <Issues issues={issues} /> : (
              <>
                <div className="tabs" role="tablist" aria-label="グラフ">
                  {charts.map((c) => <button key={c.id} role="tab" type="button" aria-selected={chart?.id === c.id} onClick={() => setChartId(c.id)}>{c.title}</button>)}
                </div>
                {chart && <ChartView spec={chart} onCanvas={(el) => (canvasRef.current = el)} />}
                <Heatmap draft={draft} result={result} />
                <p className="hint">計算方法: 重みを合計 1 に正規化し、各値を 0〜100（高いほど良い）に変換して S = Σ wⱼ·sᵢⱼ。コスト系の基準は向きを反転しています。</p>
              </>
            )}
          </section>
        )}

        {section === "sensitivity" && (
          <section aria-labelledby="h-sens">
            <h2 id="h-sens">感度分析</h2>
            {!result || !extras ? <Issues issues={issues} /> : (
              <>
                <label className="field inline"><span>重みを動かす基準</span>
                  <select value={focusId} onChange={(e) => setFocus(e.target.value)}>{p.criteria.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
                </label>
                {extras.sweep.length > 0 ? <ChartView spec={sensitivityLine(p, extras.sweep, focusId)} /> : <p className="muted">感度分析には評価基準が2つ以上必要です。</p>}
                <h3>逆転する境界</h3>
                {extras.crossovers.length === 0 ? <p>「{cname(focusId)}」の重みをどう動かしても順位は入れ替わりません。</p> : (
                  <ul>{extras.crossovers.map((x, i) => <li key={i}>重み {fmt(x.weight * 100)}% を超えると {name(x.above)} が {name(x.below)} を上回る</li>)}</ul>
                )}
                <h3>小さな重み変更への安定性（±5%）</h3>
                <table className="data"><thead><tr><th scope="col">基準</th><th scope="col">現在の重み</th><th scope="col">1位は変わらないか</th><th scope="col">1位が変わるまでの距離</th></tr></thead>
                  <tbody>{extras.stability.rows.map((r) => <tr key={r.criterionId}><th scope="row">{cname(r.criterionId)}</th><td>{fmt(r.currentWeight * 100)}%</td><td>{r.stable ? "安定" : "不安定"}</td><td>{r.nearestTopChange === null ? "-" : `${fmt(r.nearestTopChange * 100)}%`}</td></tr>)}</tbody>
                </table>
                {extras.bounds && (
                  <>
                    <h3>値の不確実性による順位の幅</h3>
                    <table className="data"><thead><tr><th scope="col">選択肢</th><th scope="col">最悪〜最良スコア</th><th scope="col">取り得る順位</th><th scope="col">シミュレーションで1位になった割合</th></tr></thead>
                      <tbody>{extras.bounds.map((b) => <tr key={b.optionId}><th scope="row">{name(b.optionId)}</th><td>{fmt(b.worstTotal)}〜{fmt(b.bestTotal)}</td><td>{b.bestRank}〜{b.worstRank} 位</td><td>{fmt((extras.winShare?.[b.optionId] ?? 0) * 100)}%</td></tr>)}</tbody>
                    </table>
                    <p className="hint">割合は入力した値の幅から一様に引いた結果で、現実の成功確率ではありません。</p>
                  </>
                )}
                <h3>シナリオ比較</h3>
                <ScenarioForm onSave={(n) => dispatch({ type: "saveScenario", name: n })} />
                {extras.scenarios.length > 0 && (
                  <table className="data"><thead><tr><th scope="col">シナリオ</th><th scope="col">1位</th><th scope="col">順位</th><th scope="col" /></tr></thead>
                    <tbody>{extras.scenarios.map((s) => <tr key={s.name}><th scope="row">{s.name}</th><td>{s.error ? "-" : name(s.ranking[0])}</td><td>{s.error ? `計算できません（${s.error}）` : s.ranking.map(name).join(" > ")}</td><td><button type="button" className="link" onClick={() => dispatch({ type: "removeScenario", name: s.name })}>削除</button></td></tr>)}</tbody>
                  </table>
                )}
              </>
            )}
          </section>
        )}

        {section === "risks" && (
          <section aria-labelledby="h-risks">
            <h2 id="h-risks">リスクと前提</h2>
            {!result ? <Issues issues={issues} /> : (
              <>
                <ul>
                  {result.results.flatMap((r) => r.violations.map((v, i) => <li key={`${r.optionId}${i}`} className="bad">{name(r.optionId)}: {cname(v.criterionId)} — {v.reason}{v.uncertain ? "（未確定）" : ""}</li>))}
                  {result.results.filter((r) => r.missing.length).map((r) => <li key={`m${r.optionId}`}>{name(r.optionId)}: 未入力 {r.missing.map(cname).join("、")}（評価済みの重み {fmt(r.coverage * 100, 0)}%）</li>)}
                  {result.assumptions.map((a, i) => <li key={`a${i}`} className="muted">{a.message}</li>)}
                </ul>
                {draft.mode === "agent" && (
                  <>
                    <button type="button" onClick={runAgent} disabled={!!offline}>Agent の行動候補を判定</button>
                    {agentOut && (
                      <table className="data"><thead><tr><th scope="col">候補</th><th scope="col">実行可否</th><th scope="col">理由</th></tr></thead>
                        <tbody>{p.options.map((o) => <tr key={o.id}><th scope="row">{o.name}</th><td>{agentOut.gates[o.id]?.allowed ? "可（自動実行はしない）" : "人の確認が必要"}</td><td>{agentOut.gates[o.id]?.reason}</td></tr>)}</tbody>
                      </table>
                    )}
                    {agentOut && <p className="hint">Security Agent: {agentOut.security}。Jev の判断は実行権限の代わりになりません。</p>}
                  </>
                )}
              </>
            )}
          </section>
        )}

        {section === "conclusion" && (
          <section aria-labelledby="h-concl">
            <h2 id="h-concl">結論</h2>
            {!result ? <Issues issues={issues} /> : (
              <>
                <p className="verdict">
                  {result.recommended ? <>推奨: <strong>{name(result.recommended)}</strong>（{fmt(result.results.find((r) => r.optionId === result.recommended)?.total)} / 100）</>
                    : <>まだ決めきれません。{result.ties.length ? "同点の選択肢があります。" : "情報が足りない、または条件を満たす選択肢がありません。"}根拠か値を追加してください。</>}
                </p>
                <fieldset className="group">
                  <legend>Jev で再評価</legend>
                  <select aria-label="プロバイダ" value={provider} onChange={(e) => { setProvider(e.target.value); setModel(status?.providers.find((x) => x.id === e.target.value)?.models[0]?.id ?? ""); }}>
                    {(status?.providers ?? [{ id: "mock", label: "Mock (offline demo)", external: false, configured: true, models: [] }]).map((x) => <option key={x.id} value={x.id}>{x.label}{x.external && !x.configured ? "（キー未設定）" : ""}</option>)}
                  </select>
                  <select aria-label="モデル" value={model} onChange={(e) => setModel(e.target.value)}>
                    {(selectedProvider?.models ?? []).map((m) => <option key={m.id} value={m.id}>{m.id}{m.free ? "（無料）" : "（有料）"}</option>)}
                  </select>
                  <button type="button" onClick={runJev} disabled={busy || !!offline || draft.mode === "manual"}>{busy ? "評価中…" : "Jev で評価"}</button>
                  {draft.mode === "manual" && <span className="hint">Manual モードでは外部 AI を使いません。</span>}
                  {status && selectedProvider?.external && (
                    <span className="hint">
                      外部送信: {status.settings.externalEnabled ? "許可" : "未許可"} · 有料モデル: {status.settings.allowPaidModels ? "許可" : "未許可"}
                      <button type="button" className="link" onClick={() => api.settings({ externalEnabled: !status.settings.externalEnabled }).then(refreshStatus)}>外部送信を{status.settings.externalEnabled ? "止める" : "許可する"}</button>
                      <button type="button" className="link" onClick={() => api.settings({ allowPaidModels: !status.settings.allowPaidModels }).then(refreshStatus)}>有料モデルを{status.settings.allowPaidModels ? "止める" : "許可する"}</button>
                    </span>
                  )}
                </fieldset>
                {jev && (
                  <table className="data"><caption>再評価の前後</caption><thead><tr><th scope="col">選択肢</th><th scope="col">前</th><th scope="col">後</th><th scope="col">差</th></tr></thead>
                    <tbody>{jev.diff.map((r) => <tr key={r.id}><th scope="row">{name(r.id)}</th><td>{fmt(r.before)}</td><td>{fmt(r.after)}</td><td>{r.delta === null ? "-" : `${r.delta >= 0 ? "+" : ""}${fmt(r.delta)}`}</td></tr>)}</tbody>
                  </table>
                )}
                {jev?.choice && <p className="hint">Jev の選択: {jev.choice.choice}（確信度 {fmt(jev.choice.confidence * 100)}%）。確率・確信度・総合スコアは別の値です。</p>}
                <fieldset className="group">
                  <legend>最終決定（人が決めます）</legend>
                  <select aria-label="決定する選択肢" value={draft.finalDecision?.optionId ?? ""} onChange={(e) => dispatch({ type: "meta", patch: { finalDecision: e.target.value ? { optionId: e.target.value, rationale: draft.finalDecision?.rationale ?? "", decidedAt: new Date().toISOString() } : undefined } })}>
                    <option value="">未決定</option>
                    {p.options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                  {draft.finalDecision && <input aria-label="理由" placeholder="理由" value={draft.finalDecision.rationale} onChange={(e) => dispatch({ type: "meta", patch: { finalDecision: { ...draft.finalDecision!, rationale: e.target.value } } })} />}
                </fieldset>
              </>
            )}
          </section>
        )}

        {section === "record" && (
          <section aria-labelledby="h-record">
            <h2 id="h-record">決定記録</h2>
            <div className="row">
              <button type="button" onClick={save} disabled={!result || !!offline}>{draft.id ? "記録を更新" : "記録を保存"}</button>
              {(status?.exportFormats ?? []).map((f) => <button key={f} type="button" onClick={() => download(f)} disabled={!draft.id}>{f.toUpperCase()} で書き出す</button>)}
              <button type="button" onClick={() => download("png")}>表示中のグラフを PNG</button>
            </div>
            <label className="field"><span>決定後の結果メモ</span>
              <textarea rows={3} value={draft.outcome?.note ?? ""} onChange={(e) => dispatch({ type: "meta", patch: { outcome: { note: e.target.value, recordedAt: new Date().toISOString() } } })} />
            </label>
            <h3>履歴</h3>
            {history.length === 0 ? <p className="muted">保存された決定はまだありません。</p> : (
              <ul className="list">{history.map((h) => <li key={h.id}><button type="button" className="link" onClick={() => openRecord(h.id)}>{h.title || "無題"}</button> <span className="muted">{h.mode} · {new Date(h.updatedAt).toLocaleString()}</span></li>)}</ul>
            )}
          </section>
        )}
      </main>

      {result && (
        <aside className="ranking" aria-label="現在の順位">
          <h2>順位</h2>
          <ol>
            {result.ranking.map((id) => <li key={id}><span>{name(id)}</span><b>{fmt(result.results.find((r) => r.optionId === id)?.total)}</b></li>)}
          </ol>
          {result.results.filter((r) => !r.eligible).map((r) => <p key={r.optionId} className="bad">{name(r.optionId)}: 除外</p>)}
        </aside>
      )}
    </div>
  );
}

function Issues({ issues }: { issues: string[] }) {
  return <ul className="issues">{issues.map((i) => <li key={i}>{i}</li>)}</ul>;
}

type Dispatch = (a: Parameters<typeof reducer>[1]) => void;

function CriterionEditor({ c, weight, dispatch }: { c: Criterion; weight: number | undefined; dispatch: Dispatch }) {
  const levels = c.scale.kind === "ordinal" ? ordinalLevelValues(c) : null;
  const rule = c.mandatory;
  const setRule = (kind: string, value?: number) => {
    const next: MandatoryRule | undefined = kind === "" ? undefined : kind === "yes" ? { kind: "yes", threshold: value ?? 0.7 } : { kind: kind as "min" | "max", value: value ?? 0 };
    dispatch({ type: "setMandatory", id: c.id, rule: next });
  };
  return (
    <fieldset className="criterion">
      <legend><input aria-label="基準名" value={c.name} onChange={(e) => dispatch({ type: "updateCriterion", id: c.id, patch: { name: e.target.value } })} /></legend>
      <label className="field inline"><span>重み {weight === undefined ? "" : `${(weight * 100).toFixed(0)}%`}</span>
        <input type="range" min={0} max={100} value={c.weight} aria-valuetext={`${c.weight}`} onChange={(e) => dispatch({ type: "updateCriterion", id: c.id, patch: { weight: Number(e.target.value) } })} />
      </label>
      <label className="field inline"><span>向き</span>
        <select value={c.direction} onChange={(e) => dispatch({ type: "updateCriterion", id: c.id, patch: { direction: e.target.value as Criterion["direction"] } })}>
          <option value="benefit">高いほど良い</option><option value="cost">低いほど良い（コスト・リスク）</option>
        </select>
      </label>
      <label className="field inline"><span>尺度</span>
        <select value={c.scale.kind} onChange={(e) => dispatch({ type: "setScale", id: c.id, scale: e.target.value === "numeric" ? { kind: "numeric", min: 0, max: 100 } : { kind: "ordinal", levels: ["低い", "中", "高い"] } })}>
          <option value="ordinal">段階</option><option value="numeric">数値</option>
        </select>
      </label>
      {c.scale.kind === "numeric" ? (
        <span className="row">
          <input type="number" aria-label="最小" value={c.scale.min} onChange={(e) => dispatch({ type: "setScale", id: c.id, scale: { ...(c.scale as NumericScale), min: Number(e.target.value) } })} />
          〜
          <input type="number" aria-label="最大" value={c.scale.max} onChange={(e) => dispatch({ type: "setScale", id: c.id, scale: { ...(c.scale as NumericScale), max: Number(e.target.value) } })} />
          <input aria-label="単位" placeholder="単位" value={c.scale.unit ?? ""} onChange={(e) => dispatch({ type: "setScale", id: c.id, scale: { ...(c.scale as NumericScale), unit: e.target.value } })} />
        </span>
      ) : (
        <span className="field">
          <input aria-label="段階（読点区切り、低い順）" value={c.scale.levels.join("、")} onChange={(e) => dispatch({ type: "setScale", id: c.id, scale: { kind: "ordinal", levels: e.target.value.split(/[、,]/).map((s) => s.trim()).filter(Boolean) } })} />
          <span className="hint">
            数値への変換: {c.scale.levels.map((l, i) => `${l}=${levels?.values[i]?.toFixed(0)}`).join(" / ")}{levels?.assumedEqualInterval ? "（等間隔と仮定）" : ""}
            <button type="button" className="link" onClick={() => {
              const input = prompt("各段階の値（0〜100、低い順、カンマ区切り）", levels?.values.map((v) => v.toFixed(0)).join(","));
              if (!input) return;
              const values = input.split(",").map(Number);
              dispatch({ type: "setScale", id: c.id, scale: { kind: "ordinal", levels: (c.scale as { levels: string[] }).levels, values } });
            }}>変換値を変更</button>
          </span>
        </span>
      )}
      <label className="field inline"><span>必須条件</span>
        <select value={rule?.kind ?? ""} onChange={(e) => setRule(e.target.value)}>
          <option value="">なし</option><option value="min">下限</option><option value="max">上限（リスク許容度など）</option><option value="yes">満たす（Jev の Yes/No）</option>
        </select>
        {rule && rule.kind !== "yes" && rule.kind !== "equals" && <input type="number" aria-label="必須条件の値" value={rule.value} onChange={(e) => setRule(rule.kind, Number(e.target.value))} />}
        {rule?.kind === "yes" && <input type="number" step={0.05} min={0} max={1} aria-label="必要な確率" value={rule.threshold} onChange={(e) => setRule("yes", Number(e.target.value))} />}
      </label>
      <button type="button" className="danger" onClick={() => dispatch({ type: "removeCriterion", id: c.id })}>この基準を削除</button>
    </fieldset>
  );
}

function Matrix({ draft, dispatch }: { draft: Draft; dispatch: Dispatch }) {
  const p = draft.problem;
  if (!p.options.length || !p.criteria.length) return null;
  return (
    <>
      <h3>評価マトリクス（手入力・補正）</h3>
      <div className="scroll">
        <table className="data matrix">
          <thead><tr><th scope="col">選択肢</th>{p.criteria.map((c) => <th key={c.id} scope="col">{c.name}</th>)}</tr></thead>
          <tbody>
            {p.options.map((o) => (
              <tr key={o.id}>
                <th scope="row">{o.name}</th>
                {p.criteria.map((c) => {
                  const a = p.matrix[o.id]?.[c.id];
                  const set = (patch: Parameters<typeof dispatch>[0] extends never ? never : any) => dispatch({ type: "setCell", optionId: o.id, criterionId: c.id, patch });
                  return (
                    <td key={c.id}>
                      {c.scale.kind === "ordinal" ? (
                        <select aria-label={`${o.name} の ${c.name}`} value={a?.value === null || a?.value === undefined ? "" : String(Math.round(a.value))} onChange={(e) => set(e.target.value === "" ? null : { value: Number(e.target.value), source: "manual", levelProbabilities: undefined })}>
                          <option value="">未入力</option>
                          {c.scale.levels.map((l, i) => <option key={i} value={i}>{l}</option>)}
                        </select>
                      ) : (
                        <input type="number" aria-label={`${o.name} の ${c.name}`} value={a?.value ?? ""} onChange={(e) => set(e.target.value === "" ? null : { value: Number(e.target.value), source: "manual" })} />
                      )}
                      {a?.source === "jev" && <small className="muted">Jev{a.confidence !== undefined ? ` 確信度 ${(a.confidence * 100).toFixed(0)}%` : ""}{a.yesProbability !== undefined ? ` P(Yes) ${(a.yesProbability * 100).toFixed(0)}%` : ""}</small>}
                      <details>
                        <summary>幅</summary>
                        <input type="number" aria-label="下限" placeholder="下限" value={a?.range?.low ?? ""} onChange={(e) => set({ range: e.target.value === "" ? undefined : { low: Number(e.target.value), high: a?.range?.high ?? Number(e.target.value) } })} />
                        <input type="number" aria-label="上限" placeholder="上限" value={a?.range?.high ?? ""} onChange={(e) => set({ range: e.target.value === "" ? undefined : { low: a?.range?.low ?? Number(e.target.value), high: Number(e.target.value) } })} />
                      </details>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Heatmap({ draft, result }: { draft: Draft; result: AnalysisResult }) {
  const p = draft.problem;
  const cells = heatmap(p, result);
  return (
    <div className="scroll">
      <table className="data heat">
        <caption>評価マトリクス（0〜100、高いほど良い）</caption>
        <thead><tr><th scope="col">選択肢</th>{p.criteria.map((c) => <th key={c.id} scope="col">{c.name}</th>)}<th scope="col">総合</th></tr></thead>
        <tbody>
          {result.results.map((r) => (
            <tr key={r.optionId} className={r.eligible ? "" : "excluded"}>
              <th scope="row">{p.options.find((o) => o.id === r.optionId)?.name}</th>
              {p.criteria.map((c) => {
                const cell = cells.find((x) => x.optionId === r.optionId && x.criterionId === c.id)!;
                return <td key={c.id} style={{ background: cell.background, color: cell.foreground }}>{cell.value ?? "-"}</td>;
              })}
              <td><b>{r.total.toFixed(1)}</b></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function EvidenceSection({ draft, dispatch }: { draft: Draft; dispatch: Dispatch }) {
  const [summary, setSummary] = useState("");
  const [source, setSource] = useState("");
  const [optionId, setOptionId] = useState("");
  return (
    <section aria-labelledby="h-evidence">
      <h2 id="h-evidence">根拠</h2>
      <p className="hint">Jev に送るのは要約と出典だけです。API キーや社外秘の原文は入れないでください。</p>
      <ul className="list">
        {draft.evidence.map((e) => (
          <li key={e.id}>{e.summary} <span className="muted">{[e.optionId && draft.problem.options.find((o) => o.id === e.optionId)?.name, e.source, e.retrievedAt && new Date(e.retrievedAt).toLocaleString()].filter(Boolean).join(" · ")}</span>
            <button type="button" className="link" onClick={() => dispatch({ type: "removeEvidence", id: e.id })}>削除</button></li>
        ))}
      </ul>
      <form className="row" onSubmit={(ev) => { ev.preventDefault(); if (!summary.trim()) return; dispatch({ type: "addEvidence", evidence: { id: newId("e"), summary: summary.trim(), source: source.trim() || undefined, optionId: optionId || undefined, retrievedAt: new Date().toISOString() } }); setSummary(""); setSource(""); }}>
        <input aria-label="根拠の要約" placeholder="根拠の要約" value={summary} onChange={(e) => setSummary(e.target.value)} />
        <input aria-label="出典" placeholder="出典 URL など" value={source} onChange={(e) => setSource(e.target.value)} />
        <select aria-label="対象の選択肢" value={optionId} onChange={(e) => setOptionId(e.target.value)}>
          <option value="">全体</option>{draft.problem.options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
        <button type="submit">追加</button>
      </form>
    </section>
  );
}

function ScenarioForm({ onSave }: { onSave: (name: string) => void }) {
  const [n, setN] = useState("");
  return (
    <form className="row" onSubmit={(e) => { e.preventDefault(); if (n.trim()) { onSave(n.trim()); setN(""); } }}>
      <input aria-label="シナリオ名" placeholder="今の重みをシナリオとして保存" value={n} onChange={(e) => setN(e.target.value)} />
      <button type="submit">保存</button>
    </form>
  );
}
