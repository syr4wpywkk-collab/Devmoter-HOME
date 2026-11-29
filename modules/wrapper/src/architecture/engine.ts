// AI Architecture Engine, deterministic core. Proposals (from rules today, from a
// BYOK model or Jev later) are only accepted after `verifyStack` checks them
// against the allowlist, licenses and what this host can actually build.

import { FRAMEWORKS, findFramework, IMPLEMENTED_MODES, type FrameworkId, type GenerationMode, type OutputTarget } from "../../../../packages/wrapper-contracts/src/index.ts";
import type { HostCapabilities } from "../build/host.ts";

export const CRITERIA = [
  { id: "security", label: "セキュリティ" },
  { id: "performance", label: "実行性能" },
  { id: "memory", label: "メモリ使用量" },
  { id: "storage", label: "ストレージ使用量" },
  { id: "devEfficiency", label: "開発効率" },
  { id: "maintainability", label: "保守性" },
  { id: "license", label: "ライセンス" },
  { id: "crossPlatform", label: "クロスプラットフォーム" },
  { id: "selfHost", label: "セルフホスト適合性" }
] as const;
export type CriterionId = (typeof CRITERIA)[number]["id"];
export type Weights = Record<CriterionId, number>;

export const DEFAULT_WEIGHTS: Weights = { security: 5, performance: 3, memory: 4, storage: 3, devEfficiency: 2, maintainability: 3, license: 4, crossPlatform: 3, selfHost: 5 };

// 1-5 estimates from the Wrapper rule base. They compare options; they are not
// benchmarks and do not predict real-world success.
const RUNTIME_SCORES: Record<OutputTarget, { scores: Record<CriterionId, number>; notes: string }> = {
  pwa: { scores: { security: 4, performance: 3, memory: 5, storage: 5, devEfficiency: 5, maintainability: 5, license: 5, crossPlatform: 4, selfHost: 5 }, notes: "No extra runtime; runs in the installed browser. Cannot embed sites that forbid framing." },
  tauri: { scores: { security: 5, performance: 4, memory: 4, storage: 4, devEfficiency: 3, maintainability: 4, license: 5, crossPlatform: 4, selfHost: 4 }, notes: "System WebView, Rust core, capability-based IPC. Needs Rust and WebKitGTK/WebView2 to build." },
  android: { scores: { security: 4, performance: 4, memory: 4, storage: 4, devEfficiency: 4, maintainability: 4, license: 5, crossPlatform: 2, selfHost: 4 }, notes: "Plain Android project on the platform WebView; Android only. APK is built with Gradle outside Wrapper." },
  ios: { scores: { security: 4, performance: 4, memory: 4, storage: 4, devEfficiency: 3, maintainability: 4, license: 4, crossPlatform: 1, selfHost: 3 }, notes: "UIKit + WKWebView Xcode project generated on Linux; the IPA is built on macOS (GitHub Actions / Codemagic / own Mac)." },
  electron: { scores: { security: 3, performance: 3, memory: 2, storage: 2, devEfficiency: 4, maintainability: 4, license: 4, crossPlatform: 4, selfHost: 4 }, notes: "Bundles Chromium (~100 MB+ per app); predictable rendering across OSes." }
};

export interface CandidateScore {
  id: OutputTarget;
  name: string;
  total: number;
  scores: Record<CriterionId, number>;
  contributions: Record<CriterionId, number>;
  notes: string;
  eligible: boolean;
  ineligibleReason: string | null;
}

export interface ArchitectureRequest {
  url: string | null;
  apiSpecUrl: string | null;
  apiBaseUrl: string | null;
  requirements: string;
  platforms: OutputTarget[];
  mode: GenerationMode | "auto";
  database: "auto" | "none" | "sqlite";
  frameAllowed: boolean | null;
  enhancements: string[];
  extraServiceCount: number;
}

export interface ModeDecision {
  mode: GenerationMode;
  implemented: boolean;
  reasons: string[];
}

export function recommendMode(req: ArchitectureRequest): ModeDecision {
  if (req.mode !== "auto") return { mode: req.mode, implemented: IMPLEMENTED_MODES.includes(req.mode), reasons: ["選択されたモードを使用"] };
  const text = req.requirements.toLowerCase();
  const reasons: string[] = [];
  let mode: GenerationMode = "simple-wrapper";
  if (req.extraServiceCount > 0) { mode = "service-integration"; reasons.push("複数のサービスが指定されている"); }
  else if (/バックエンド|データベース|db\b|backend|database|crud|ユーザー管理|full.?stack/.test(text) && !req.url) { mode = "full-application"; reasons.push("要件にバックエンド・データベースの記述があり、既存サービスの URL がない"); }
  else if ((req.apiSpecUrl || req.apiBaseUrl) && !req.url) { mode = "api-native"; reasons.push("API 仕様が指定され、Web 画面の URL がない"); }
  else if (req.url && (req.enhancements.length > 0 || /ブックマーク|bookmark|ショートカット|検索/.test(text))) { mode = "enhanced-wrapper"; reasons.push("既存サービスにローカル追加機能（ブックマーク等）を求めている"); }
  else if (req.url) reasons.push("既存 Web サービスをそのまま表示すれば要件を満たす");
  else reasons.push("URL も API もないため、既定の Simple Wrapper を候補にした");
  return { mode, implemented: IMPLEMENTED_MODES.includes(mode), reasons };
}

export function scoreRuntimes(req: ArchitectureRequest, weights: Weights): CandidateScore[] {
  const weightSum = Object.values(weights).reduce((a, b) => a + Math.max(0, b), 0) || 1;
  return (Object.keys(RUNTIME_SCORES) as OutputTarget[]).map((id) => {
    const { scores, notes } = RUNTIME_SCORES[id];
    const contributions = {} as Record<CriterionId, number>;
    let total = 0;
    for (const c of CRITERIA) {
      const value = (Math.max(0, weights[c.id]) * scores[c.id]) / (5 * weightSum) * 100;
      contributions[c.id] = Math.round(value * 10) / 10;
      total += value;
    }
    let ineligibleReason: string | null = null;
    if (id === "pwa" && req.frameAllowed === false && req.url) ineligibleReason = "対象サイトが埋め込みを禁止しているため、PWA ではサイトを内包できない（別ウィンドウ起動になる）";
    return { id, name: findFramework(id)?.name ?? id, total: Math.round(total * 10) / 10, scores, contributions, notes, eligible: ineligibleReason === null, ineligibleReason };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.total - a.total);
}

export interface StackCheck {
  id: string;
  allowlisted: boolean;
  license: string;
  licenseNote: string | null;
  generator: string;
  buildableHere: boolean;
  buildNote: string;
}

/** Deterministic verification of a proposed stack; unknown ids are rejected outright. */
export function verifyStack(ids: string[], host: HostCapabilities): { ok: boolean; checks: StackCheck[]; rejected: string[] } {
  const checks: StackCheck[] = [];
  const rejected: string[] = [];
  for (const id of ids) {
    const entry = findFramework(id);
    if (!entry) { rejected.push(id); continue; }
    const target = host.targets.find((t) => t.id === id);
    const missing = entry.toolchain.filter((tool) => !host.tools[tool]);
    const buildableHere = target ? target.buildable : missing.length === 0 && entry.generator === "implemented";
    checks.push({
      id, allowlisted: true, license: entry.license, licenseNote: entry.licenseNote ?? null, generator: entry.generator, buildableHere,
      buildNote: target ? target.reason : missing.length ? `missing toolchain: ${missing.join(", ")}` : entry.generator === "implemented" ? "ok" : "generator not implemented yet"
    });
  }
  return { ok: rejected.length === 0, checks, rejected };
}

export interface ArchitectureProposal {
  mode: ModeDecision;
  runtimes: CandidateScore[];
  selected: OutputTarget[];
  frontend: FrameworkId;
  backend: { framework: FrameworkId | "none"; reason: string };
  database: { engine: FrameworkId | "none"; provider: "none" | "wrapper-local" | "base"; reason: string };
  verification: ReturnType<typeof verifyStack>;
  weights: Weights;
  decisionSource: "local-rules";
  jev: { available: false; reason: string };
  disclaimer: string;
}

export function proposeArchitecture(req: ArchitectureRequest, host: HostCapabilities, weights: Weights = DEFAULT_WEIGHTS): ArchitectureProposal {
  const mode = recommendMode(req);
  const runtimes = scoreRuntimes(req, weights);
  const requested = req.platforms.length ? req.platforms : [runtimes.find((r) => r.eligible)?.id ?? "pwa"];
  // API Native needs the local gateway, so the MVP emits it as a PWA only.
  const selected = mode.mode === "api-native" ? (["pwa"] as OutputTarget[]) : requested.filter((p) => findFramework(p));
  const frontend: FrameworkId = mode.mode === "api-native" ? "vanilla-ts" : "existing-webview";
  const wantsDb = req.database === "sqlite" || (req.database === "auto" && (mode.mode === "enhanced-wrapper" || mode.mode === "full-application"));
  const needsGateway = mode.mode === "api-native";
  const backend = needsGateway
    ? { framework: "node" as FrameworkId, reason: "API キーをブラウザに渡さないため、ローカルゲートウェイ経由で API を呼ぶ" }
    : wantsDb ? { framework: "node" as FrameworkId, reason: "ローカルデータ（ブックマーク等）をアプリ専用 DB に保存する" }
    : { framework: "none" as const, reason: "既存サービスの表示のみで、サーバー処理は不要" };
  const database = wantsDb
    ? { engine: "sqlite" as FrameworkId, provider: "wrapper-local" as const, reason: "単一利用者・小容量のローカルデータには SQLite が最小構成。BASE はアプリ単位の認可が未実装のため未使用" }
    : { engine: "none" as const, provider: "none" as const, reason: "保存するデータがない" };
  const ids: string[] = [frontend, ...selected];
  if (backend.framework !== "none") ids.push(backend.framework);
  if (database.engine !== "none") ids.push(database.engine);
  return {
    mode, runtimes, selected, frontend, backend, database,
    verification: verifyStack(ids, host),
    weights,
    decisionSource: "local-rules",
    jev: { available: false, reason: "Jev / Decide API は HOME にまだ存在しないため、ローカルの決定ルールで評価した" },
    disclaimer: "評価値は Wrapper のルールベースによる相対比較で、実測性能や成功確率ではありません。"
  };
}

export const ALLOWLIST = FRAMEWORKS;
