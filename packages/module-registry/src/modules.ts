import type { ModuleDefinition } from "./types.ts";

// Built-in DevMoter modules. Facts here come from each module's README and
// manifest in modules/; capabilities say what the module ships today, not
// what HOME has wired up. Add a module by appending a definition.

export const fastModule: ModuleDefinition = {
  id: "fast",
  name: "DevMoter FAST",
  nav: "development",
  icon: "code",
  description: {
    ja: "AI・統合開発環境。OpenCode / Codex / Qwen Code、プロジェクト、ターミナルを1つのワークスペースに集約。",
    en: "AI-integrated development environment: OpenCode, Codex, Qwen Code, projects and terminal in one workspace."
  },
  directory: "modules/fast",
  kind: "service",
  versionSource: { type: "package-json", file: "package.json" },
  // FAST answers /api/health only after its OpenCode check (up to 2.5 s) and bridge checks finish.
  health: { urlEnv: "DEVMOTER_HOME_FAST_URL", path: "/api/health", versionField: "version", openPath: "/", timeoutMs: 4000 },
  startHint: { cwd: "modules/fast", command: "npm ci && npm run build && npm start" },
  capabilities: [
    { id: "workspace", label: { ja: "統合ワークスペース", en: "Unified workspace" }, status: "available" },
    { id: "ai-sessions", label: { ja: "AI セッション", en: "AI sessions" }, status: "available" },
    { id: "office", label: { ja: "Office 連携（一部）", en: "Office integration (partial)" }, status: "planned" }
  ],
  // FAST's security gate/sign-in is opt-in; without the Security Agent URL it behaves as before.
  dependencies: [
    { module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["countermeasures", "secrets", "logins"], reason: "optional sign-in, defense gate and Secret Broker" },
    { module: "base", version: "^0.1.0", optional: true, capabilities: ["rest-api"], reason: "optional sign-in history storage" }
  ],
  order: 10
};

export const devagentModule: ModuleDefinition = {
  id: "devagent",
  name: "DevMoter Agent",
  nav: "agent",
  icon: "agent",
  description: {
    ja: "Hermes Agent を実行エンジンとする自律型 AI エージェント。独自 UI とローカル制御プレーン（apps/agent）。",
    en: "Autonomous AI agent running on the Hermes Agent engine, with its own UI and local control plane (apps/agent)."
  },
  // apps/agent is the DevMoter-owned UI and control plane; modules/devagent is the Hermes engine it drives.
  directory: "apps/agent",
  kind: "service",
  versionSource: { type: "package-json", file: "package.json" },
  health: { urlEnv: "DEVMOTER_HOME_AGENT_URL", path: "/healthz", versionField: "version", openPath: "/" },
  startHint: {
    cwd: "apps/agent",
    command: "# Hermes engine, in another terminal:\n# cd ../../modules/devagent && source ./activate && API_SERVER_ENABLED=true API_SERVER_KEY=<key> ./hermes gateway run\nnpm ci && npm run build\nHERMES_API_KEY=<key> npm start  # sign in with ~/.devmoter/agent/access-token"
  },
  capabilities: [
    { id: "agent-runs", label: { ja: "エージェント実行", en: "Agent runs" }, status: "available" },
    { id: "sessions", label: { ja: "セッション履歴", en: "Session history" }, status: "available" },
    { id: "approvals", label: { ja: "承認とポリシー", en: "Approvals and policy" }, status: "available" },
    { id: "automations", label: { ja: "自動化", en: "Automations" }, status: "planned" }
  ],
  // The control plane can ask the Security Agent to approve sensitive Hermes operations.
  dependencies: [
    { module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["secrets", "countermeasures"], reason: "optional Secret Broker and fail-closed defense checks" }
  ],
  order: 20
};

export const baseModule: ModuleDefinition = {
  id: "base",
  name: "DevMoter BASE",
  nav: "database",
  icon: "database",
  description: {
    ja: "PostgreSQL・SQLite・DuckDB・Valkey を統合するデータ基盤。ローカル検証専用の段階。",
    en: "Data platform unifying PostgreSQL, SQLite, DuckDB and Valkey. Local verification stage."
  },
  directory: "modules/base",
  kind: "service",
  versionSource: { type: "package-json", file: "package.json" },
  health: { urlEnv: "DEVMOTER_HOME_BASE_URL", path: "/v1/health" },
  startHint: {
    cwd: "modules/base",
    command: "npm ci && npm run build:engines -- sqlite\n[ -f devmoter-base.config.json ] || cp devmoter-base.config.example.json devmoter-base.config.json\nmkdir -p data\nnpm start"
  },
  capabilities: [
    { id: "rest-api", label: { ja: "統合 REST API", en: "Unified REST API" }, status: "available" },
    { id: "admin-ui", label: { ja: "管理 UI", en: "Admin UI" }, status: "planned" }
  ],
  // BASE's defense gate is opt-in; without the Security Agent URL it behaves as before.
  dependencies: [
    { module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["countermeasures"], reason: "optional defense gate for database mutations" }
  ],
  order: 30
};

export const officeModule: ModuleDefinition = {
  id: "office",
  name: "DevMoter Office",
  nav: "office",
  icon: "document",
  description: {
    ja: "文書・表計算・プレゼンテーションの形式エンジン（PPTX / PDF / XLSX パッケージ）。",
    en: "Format engines for documents, spreadsheets and presentations (PPTX / PDF / XLSX packages)."
  },
  directory: "modules/office",
  kind: "library",
  versionSource: { type: "package-json", file: "package.json" },
  capabilities: [
    { id: "pptx", label: { ja: "PPTX 生成・編集", en: "PPTX generation and editing" }, status: "available" },
    { id: "pdf", label: { ja: "PDF 操作", en: "PDF manipulation" }, status: "available" },
    { id: "xlsx", label: { ja: "XLSX 読み書き", en: "XLSX reading and writing" }, status: "available" },
    { id: "editor", label: { ja: "HOME からの文書作成", en: "Document authoring from HOME" }, status: "planned" }
  ],
  order: 40
};

export const mathEngineModule: ModuleDefinition = {
  id: "math-engine",
  name: "Math Engine",
  nav: "mathematics",
  icon: "sigma",
  description: {
    ja: "Rust 製の表計算数式エンジン。100 関数、差分再計算、WASM バインディング。",
    en: "Rust spreadsheet formula engine: 100 functions, incremental recalculation, WASM bindings."
  },
  directory: "modules/math-engine",
  kind: "library",
  versionSource: { type: "cargo-workspace", file: "Cargo.toml" },
  capabilities: [
    { id: "formulas", label: { ja: "数式評価（CLI / WASM）", en: "Formula evaluation (CLI / WASM)" }, status: "available" },
    { id: "calculator", label: { ja: "HOME の計算ツール", en: "Calculator in HOME" }, status: "planned" }
  ],
  order: 50
};

export const securityAgentModule: ModuleDefinition = {
  id: "security-agent",
  name: "Security Agent",
  nav: "security",
  icon: "shield",
  description: {
    ja: "権限・監査・復旧・検知の Security Core と、ローカルスキャン結果を読み取り専用で返す Security Agent。",
    en: "Security Core for permissions, audit, recovery and detection, plus a Security Agent that serves local scan results read-only."
  },
  directory: "modules/security-agent",
  kind: "service",
  versionSource: { type: "cargo-workspace", file: "Cargo.toml" },
  health: { urlEnv: "DEVMOTER_HOME_SECURITY_URL", path: "/v1/health", versionField: "version" },
  startHint: { cwd: "modules/security-agent", command: "cargo run --release -p devmoter-security -- scan --root ../.. && cargo run --release -p devmoter-security -- serve" },
  capabilities: [
    { id: "permissions", label: { ja: "権限管理（Security Core）", en: "Permission management (Security Core)" }, status: "available" },
    { id: "recovery", label: { ja: "独立復旧 CLI", en: "Independent recovery CLI" }, status: "available" },
    { id: "secrets", label: { ja: "パスワード・機密情報管理", en: "Password and secret management" }, status: "available" },
    { id: "logins", label: { ja: "ログイン情報管理", en: "Login management" }, status: "available" },
    { id: "detection", label: { ja: "インシデント発見（ローカルスキャン）", en: "Incident detection (local scans)" }, status: "available" },
    { id: "countermeasures", label: { ja: "カウンター機構", en: "Countermeasures" }, status: "available" }
  ],
  order: 60
};

/** Wrapper is an active service module. Its protected operational state remains service-token gated. */
export const wrapperModule: ModuleDefinition = {
  id: "wrapper",
  name: "DevMoter Wrapper",
  nav: "projects",
  icon: "archive",
  description: {
    ja: "既存の Web サービスや OpenAPI からローカルアプリを生成・検査・実行する Wrapper。",
    en: "Generates, scans and runs local apps from existing web services or OpenAPI descriptions."
  },
  directory: "modules/wrapper",
  kind: "service",
  versionSource: { type: "package-json", file: "package.json" },
  health: { urlEnv: "DEVMOTER_HOME_WRAPPER_URL", path: "/v1/integration/health", openPath: "/" },
  startHint: { cwd: "modules/wrapper", command: "npm ci && npm start" },
  capabilities: [
    { id: "app-generation", label: { ja: "アプリ生成（PWA / API Native）", en: "App generation (PWA / API Native)" }, status: "available" },
    { id: "local-runtime", label: { ja: "隔離されたローカル実行", en: "Isolated local runtime" }, status: "available" },
    { id: "binary-builds", label: { ja: "署名済みバイナリビルド", en: "Signed binary builds" }, status: "planned" }
  ],
  dependencies: [
    { module: "security-agent", version: "^0.2.0", optional: true, reason: "Optional loopback countermeasure checks, HOME service-token validation and brokered secret delivery. Wrapper keeps its local approval controls when absent." }
  ],
  order: 70
};

export const builtinModules: readonly ModuleDefinition[] = [
  fastModule,
  devagentModule,
  baseModule,
  officeModule,
  mathEngineModule,
  securityAgentModule,
  wrapperModule
];

/** Full product-module catalog active in HOME's navigation registry. */
export const catalogModules: readonly ModuleDefinition[] = builtinModules;
