export interface Step { id: string; label: string; status: "done" | "skipped" | "failed" | "pending" | "blocked" | "attention"; detail: string }
export interface Finding { severity: "block" | "warn" | "info"; rule: string; message: string; file?: string }
export interface Build { id: string; at: string; ok: boolean; manifestHash: string; files: number; bytes: number; log: string[]; findings: Finding[] }
export interface Candidate { id: string; name: string; total: number; scores: Record<string, number>; contributions: Record<string, number>; notes: string; eligible: boolean; ineligibleReason: string | null }
export interface StackCheck { id: string; allowlisted: boolean; license: string; licenseNote: string | null; generator: string; buildableHere: boolean; buildNote: string }
export interface Proposal {
  mode: { mode: string; implemented: boolean; reasons: string[] };
  runtimes: Candidate[];
  selected: string[];
  frontend: string;
  backend: { framework: string; reason: string };
  database: { engine: string; provider: string; reason: string };
  verification: { ok: boolean; checks: StackCheck[]; rejected: string[] };
  decisionSource: "local-rules";
  decisionEngine: { used: boolean; package: string; method: string };
  jev: { available: boolean; reason: string };
  disclaimer: string;
}
export interface Analysis {
  requestedUrl: string; finalUrl: string | null; reachable: boolean; status: number | null; error: string | null; title: string | null; description: string | null;
  responsive: boolean; themeColor: string | null; pwa: { manifestUrl: string | null; name: string | null; display: string | null; iconCount: number; serviceWorkerHint: boolean };
  navigationLinks: { text: string; href: string }[]; frameEmbedding: { allowed: boolean | null; reason: string }; externalHosts: string[]; authHints: string[];
  apiHints: string[]; browserFeatures: string[]; termsLinks: string[]; limitations: string[];
}
export interface Running { port: number; kind: string; startedAt: string; url: string }
export interface AppView {
  id: string; name: string; createdAt: string; updatedAt: string; status: string; manifestHash: string; approvedHash: string | null; currentBuild: string | null;
  lastBuildError: string | null; builds: Build[]; analysis: Analysis | null; proposal: Proposal; apiSkipped: { method: string; path: string; reason: string }[];
  quarantine: { reason: string; at: string } | null; workflow: Step[]; running: Running | null; pendingEscalations: { kind: string; value: string }[]; sourceBytes: number; dataBytes: number; artifacts: { name: string; kind: "apk" | "ios-project"; build: string; at: string; bytes: number; digest?: string; mediaType?: string; platform?: string; schemaVersion?: number }[];
}
export interface Manifest {
  id: string; name: string; version: string; mode: string; platforms: string[];
  target: { url: string | null; apiBaseUrl: string | null; apiSpecUrl: string | null; operations: { id: string; path: string; summary: string }[] };
  frontend: { framework: string }; backend: { framework: string; reason: string }; database: { engine: string; provider: string; reason: string };
  permissions: string[]; network: { allowedOrigins: string[]; exposure: string }; filesystem: { scope: string };
  secrets: { id: string; ref: string; purpose: string; header?: string; broker?: { secretId: string; destination: string; operation: string } }[];
  dependencies: { name: string; version: string; license: string; source: string }[];
  license: { app: string; notices: string[] };
  [key: string]: unknown;
}
export interface Activity { at: string; kind: string; appId: string | null; detail: string; outcome: "ok" | "refused" | "failed" }
export interface Target { id: string; label: string; buildable: boolean; exportable: boolean; reason: string }
export interface Host { os: string; arch: string; tools: Record<string, boolean>; sandbox: { bubblewrap: boolean; prlimit: boolean; reason: string }; targets: Target[] }
export interface Boot {
  version: string; modes: string[]; implementedModes: string[]; criteria: { id: string; label: string }[]; defaultWeights: Record<string, number>;
  settings: { host: string; port: number; dataDir: string; appPortRange: [number, number]; maxBuildsKept: number; exposure: string; externalPublication: string };
}
