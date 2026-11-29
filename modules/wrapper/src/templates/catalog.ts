import type { GenerationMode, OutputTarget, Permission } from "../../../../packages/wrapper-contracts/src/index.ts";

export interface TemplateEntry {
  id: string;
  name: string;
  description: string;
  mode: GenerationMode;
  platforms: OutputTarget[];
  permissions: Permission[];
  dependencies: string[];
  license: string;
  security: string[];
  version: string;
  status: "available" | "planned";
  /** Built-in templates are reviewed in the repo; AI-generated ones would need approval first. */
  origin: "built-in";
}

const base = { license: "生成物は利用者に帰属。対象サービスのコンテンツは各サービスの規約に従う", version: "1.0.0", origin: "built-in" as const };

export const TEMPLATES: readonly TemplateEntry[] = Object.freeze([
  { ...base, id: "web-desktop", name: "Web サービスのデスクトップアプリ化", description: "既存サイトを独立ウィンドウのアプリとして使う", mode: "simple-wrapper", platforms: ["pwa", "tauri", "electron"], permissions: ["network:allowed-origins"], dependencies: [], security: ["外部コンテンツに特権 IPC なし", "許可オリジン以外への遷移を遮断"], status: "available" },
  { ...base, id: "pwa", name: "PWA", description: "インストール可能な PWA シェル", mode: "simple-wrapper", platforms: ["pwa"], permissions: ["network:allowed-origins"], dependencies: [], security: ["CSP で frame-src を対象オリジンに限定"], status: "available" },
  { ...base, id: "bookmarks", name: "ブックマーク付き Web アプリ", description: "既存サイト + ローカル保存のブックマーク", mode: "enhanced-wrapper", platforms: ["pwa"], permissions: ["network:allowed-origins", "storage:app-local"], dependencies: ["sqlite"], security: ["アプリ専用 SQLite", "同一オリジン以外からのデータ API を拒否"], status: "available" },
  { ...base, id: "api-dashboard", name: "API ダッシュボード", description: "OpenAPI の GET 操作を一覧表示", mode: "api-native", platforms: ["pwa"], permissions: ["network:allowed-origins"], dependencies: ["node"], security: ["API キーはゲートウェイ側のみで使用", "許可オリジン以外へ中継しない"], status: "available" },
  { ...base, id: "personal-data", name: "個人用データ管理アプリ", description: "BASE 連携が前提", mode: "full-application", platforms: ["pwa"], permissions: ["storage:app-local"], dependencies: ["sqlite"], security: [], status: "planned" },
  { ...base, id: "tasks", name: "タスク管理", description: "Backend Generator が前提", mode: "full-application", platforms: ["pwa"], permissions: ["storage:app-local"], dependencies: ["sqlite"], security: [], status: "planned" },
  { ...base, id: "calendar", name: "カレンダー", description: "Backend Generator が前提", mode: "full-application", platforms: ["pwa"], permissions: ["storage:app-local"], dependencies: ["sqlite"], security: [], status: "planned" },
  { ...base, id: "notes", name: "ノート", description: "Backend Generator が前提", mode: "full-application", platforms: ["pwa"], permissions: ["storage:app-local"], dependencies: ["sqlite"], security: [], status: "planned" },
  { ...base, id: "ai-chat", name: "AI チャットクライアント", description: "BYOK モデル接続が前提（Phase 2）", mode: "full-application", platforms: ["pwa"], permissions: ["secrets:gateway"], dependencies: ["node"], security: [], status: "planned" },
  { ...base, id: "analytics", name: "データ分析", description: "BASE（DuckDB）連携が前提", mode: "full-application", platforms: ["pwa"], permissions: ["storage:app-local"], dependencies: ["duckdb"], security: [], status: "planned" },
  { ...base, id: "crud", name: "シンプルな CRUD アプリ", description: "Backend Generator が前提", mode: "full-application", platforms: ["pwa"], permissions: ["storage:app-local"], dependencies: ["sqlite"], security: [], status: "planned" }
] satisfies TemplateEntry[]);
