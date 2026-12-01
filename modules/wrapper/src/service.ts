import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { findFramework, permissionEscalations, secretEnvName, validateManifest, type ApplicationManifest, type ApiOperation, type PermissionChange, type ValidationIssue } from "../../../packages/wrapper-contracts/src/index.ts";
import type { WrapperConfig } from "./config.ts";
import { ActivityLog } from "./activity.ts";
import { directorySize, listFiles, readJson, resolveInside, writeFiles, writeJsonAtomic } from "./fs-util.ts";
import { analyzeService, type AnalysisReport } from "./analyzer/analyze.ts";
import { DEFAULT_WEIGHTS, proposeArchitecture, type ArchitectureProposal, type ArchitectureRequest, type Weights } from "./architecture/engine.ts";
import { androidToolchain, detectHost, type HostCapabilities } from "./build/host.ts";
import { runSandboxed } from "./build/sandbox.ts";
import { parseCreateAppInput, InputError, type CreateAppInput } from "./input.ts";
import { buildManifest, manifestHash, slugify } from "./manifest/create.ts";
import { generateApp, GenerationError } from "./generator/index.ts";
import { parseOpenApi } from "./generator/openapi.ts";
import { scanGenerated, type Finding } from "./security/scan.ts";
import { LocalDeployer, DeployRefusedError, type RunningApp } from "./deploy/local.ts";
import { createTarGz } from "./export/tar.ts";
import { safeFetch } from "./net/policy.ts";
import { securityAgentFromEnv, type DefenseDecision, type DefendedOperation, type SecurityAgentClient, type SecurityPing } from "./security/agent.ts";
import type { IntegrationFacts } from "./integration/reports.ts";

export class RefusedError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

export type StepStatus = "done" | "skipped" | "failed" | "pending" | "blocked" | "attention";
export interface WorkflowStep { id: string; label: string; status: StepStatus; detail: string }

export interface BuildRecord {
  id: string;
  at: string;
  ok: boolean;
  manifestHash: string;
  files: number;
  bytes: number;
  log: string[];
  findings: Finding[];
}

export interface AppRecord {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  manifestHash: string;
  approvedHash: string | null;
  approvedAt: string | null;
  currentBuild: string | null;
  lastBuildError: string | null;
  builds: BuildRecord[];
  analysis: AnalysisReport | null;
  proposal: ArchitectureProposal;
  apiSkipped: { method: string; path: string; reason: string }[];
  quarantine: { reason: string; at: string } | null;
  workflow: WorkflowStep[];
  artifacts?: ArtifactRecord[];
}

export interface ArtifactRecord {
  name: string;
  kind: "apk" | "ios-project";
  build: string;
  at: string;
  bytes: number;
  /** SHA-256 hex digest of the exported artifact. Absent only in records written before integration metadata existed. */
  digest?: string;
  mediaType?: "application/vnd.android.package-archive" | "application/gzip";
  platform?: "android" | "ios";
  schemaVersion?: 1;
}

export interface AppView extends AppRecord {
  generation: { mode: ApplicationManifest["mode"]; platforms: ApplicationManifest["platforms"]; frontend: ApplicationManifest["frontend"]["framework"]; backend: ApplicationManifest["backend"]["framework"]; database: ApplicationManifest["database"]["engine"] };
  status: string;
  running: RunningApp | null;
  pendingEscalations: PermissionChange[];
  sourceBytes: number;
  dataBytes: number;
}

export type BuildCheck = (sourceDir: string, manifest: ApplicationManifest) => Promise<{ ok: boolean; skipped?: boolean; output: string }>;

export interface ServiceOptions {
  fetcher?: typeof safeFetch;
  host?: HostCapabilities;
  sandboxAvailable?: () => boolean;
  buildCheck?: BuildCheck;
  apkRunner?: typeof runSandboxed;
  env?: NodeJS.ProcessEnv;
  securityAgent?: SecurityAgentClient | null;
}

const STEPS: [string, string][] = [
  ["input", "要件入力"], ["analysis", "サービス解析"], ["terms", "利用条件の確認"], ["architecture", "アーキテクチャ評価"],
  ["ai-review", "AI レビュー"], ["manifest", "Manifest 生成"], ["approval", "利用者承認"], ["security", "セキュリティ検査"],
  ["generate", "コード生成"], ["build", "ビルド・検査"], ["deploy", "ローカル起動"], ["smoke", "動作確認"], ["export", "ソース出力"]
];

function newWorkflow(): WorkflowStep[] {
  return STEPS.map(([id, label]) => ({ id, label, status: "pending", detail: "" }));
}

function setStep(record: AppRecord, id: string, status: StepStatus, detail = ""): void {
  const step = record.workflow.find((s) => s.id === id);
  if (step) { step.status = status; step.detail = detail.slice(0, 300); }
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export class WrapperService {
  readonly config: WrapperConfig;
  readonly activity: ActivityLog;
  readonly deployer: LocalDeployer;
  private readonly fetcher: typeof safeFetch;
  private readonly hostOverride: HostCapabilities | undefined;
  private readonly buildCheck: BuildCheck;
  private readonly apkRunner: typeof runSandboxed;
  private readonly env: NodeJS.ProcessEnv;
  private readonly sandboxAvailable: () => boolean;
  private readonly securityAgentClient: SecurityAgentClient | null;
  private readonly securityAgentUrlConfigured: boolean;
  private readonly busy = new Set<string>();
  private readonly reservedIds = new Set<string>();
  private readonly runningBuild = new Map<string, string>();

  constructor(config: WrapperConfig, options: ServiceOptions = {}) {
    this.config = config;
    fs.mkdirSync(path.join(config.dataDir, "apps"), { recursive: true, mode: 0o700 });
    this.activity = new ActivityLog(config.dataDir);
    this.fetcher = options.fetcher ?? safeFetch;
    this.hostOverride = options.host;
    this.env = options.env ?? process.env;
    this.sandboxAvailable = options.sandboxAvailable ?? (() => this.host().sandbox.bubblewrap);
    this.deployer = new LocalDeployer({ portRange: config.appPortRange, sandboxAvailable: this.sandboxAvailable });
    this.buildCheck = options.buildCheck ?? ((dir, manifest) => this.defaultBuildCheck(dir, manifest));
    this.apkRunner = options.apkRunner ?? runSandboxed;
    this.securityAgentClient = options.securityAgent !== undefined ? options.securityAgent : securityAgentFromEnv(this.env);
    this.securityAgentUrlConfigured = Boolean(this.env.DEVMOTER_SECURITY_AGENT_URL) || this.securityAgentClient !== null;
  }

  /** Security Agent dependency state. Values are metadata only; credentials are never exposed. */
  async securityStatus(): Promise<SecurityPing> {
    if (!this.securityAgentUrlConfigured) return { configured: false, tokenConfigured: false, available: false, reason: "not configured", version: null };
    if (!this.securityAgentClient) return { configured: true, tokenConfigured: false, available: false, reason: "invalid loopback URL configuration", version: null };
    return this.securityAgentClient.ping();
  }

  /** Optional countermeasure gate. When configured, failures are closed; when absent, legacy local controls remain authoritative. */
  async checkDefense(operation: DefendedOperation): Promise<DefenseDecision> {
    if (!this.securityAgentUrlConfigured) return { allowed: true, enforced: false, reason: "not configured" };
    if (!this.securityAgentClient) return { allowed: false, enforced: true, reason: "invalid security agent configuration" };
    return this.securityAgentClient.checkWrapperOperation(operation);
  }

  async validateHomeServiceToken(token: string) {
    if (!this.securityAgentUrlConfigured || !this.securityAgentClient) return { outcome: "unavailable" as const, reason: "security agent is not configured" };
    return this.securityAgentClient.validateHomeServiceToken(token);
  }

  async integrationFacts(): Promise<IntegrationFacts> {
    let dataDirWritable = false;
    try {
      fs.accessSync(this.config.dataDir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      dataDirWritable = true;
    } catch { /* reported by readiness */ }
    let apps: IntegrationFacts["apps"] = [];
    let appsReadable = true;
    try {
      apps = this.listApps();
    } catch {
      appsReadable = false;
    }
    return {
      host: this.host(),
      security: await this.securityStatus(),
      dataDirWritable,
      uiAvailable: fs.existsSync(path.join(this.config.uiDist, "index.html")),
      appsReadable,
      apps
    };
  }

  host(): HostCapabilities {
    return this.hostOverride ?? detectHost();
  }

  private appDir(id: string): string {
    if (!/^[a-z][a-z0-9-]{2,39}$/.test(id)) throw new RefusedError("invalid app id", 400);
    return resolveInside(path.join(this.config.dataDir, "apps"), id);
  }

  private load(id: string): { record: AppRecord; manifest: ApplicationManifest } {
    const dir = this.appDir(id);
    const record = readJson<AppRecord | null>(path.join(dir, "app.json"), null);
    const manifest = readJson<ApplicationManifest | null>(path.join(dir, "manifest.json"), null);
    if (!record || !manifest) throw new RefusedError("app not found", 404);
    return { record, manifest };
  }

  private save(record: AppRecord, manifest?: ApplicationManifest): void {
    const dir = this.appDir(record.id);
    record.updatedAt = new Date().toISOString();
    if (manifest) writeJsonAtomic(path.join(dir, "manifest.json"), manifest);
    writeJsonAtomic(path.join(dir, "app.json"), record);
  }

  private exists(id: string): boolean {
    return fs.existsSync(path.join(this.config.dataDir, "apps", id));
  }

  private status(record: AppRecord): string {
    if (record.quarantine) return "quarantined";
    if (this.deployer.get(record.id)) return "running";
    if (record.approvedHash !== record.manifestHash) return record.approvedHash ? "needs-reapproval" : "awaiting-approval";
    if (!record.currentBuild) return record.lastBuildError ? "build-failed" : "approved";
    return "stopped";
  }

  private view(record: AppRecord, manifest: ApplicationManifest): AppView {
    const dir = this.appDir(record.id);
    const approved = readJson<ApplicationManifest | null>(path.join(dir, "approved-manifest.json"), null);
    // Records from before the terms step became a notice may still say "blocked".
    const workflow = record.workflow.map((s) => (s.id === "terms" && s.status === "blocked" ? { ...s, status: "attention" as StepStatus } : s));
    return {
      ...record,
      artifacts: record.artifacts ?? [],
      generation: { mode: manifest.mode, platforms: [...manifest.platforms], frontend: manifest.frontend.framework, backend: manifest.backend.framework, database: manifest.database.engine },
      workflow,
      status: this.status(record),
      running: this.deployer.get(record.id),
      pendingEscalations: record.approvedHash === record.manifestHash ? [] : permissionEscalations(approved, manifest),
      sourceBytes: directorySize(path.join(dir, "builds")),
      dataBytes: directorySize(path.join(dir, "data"))
    };
  }

  listApps(): AppView[] {
    const root = path.join(this.config.dataDir, "apps");
    return fs.readdirSync(root).filter((id) => fs.existsSync(path.join(root, id, "app.json"))).sort().map((id) => {
      const { record, manifest } = this.load(id);
      return this.view(record, manifest);
    });
  }

  getApp(id: string): { app: AppView; manifest: ApplicationManifest; issues: ValidationIssue[] } {
    const { record, manifest } = this.load(id);
    return { app: this.view(record, manifest), manifest, issues: validateManifest(manifest) };
  }

  async analyze(url: string, allowPrivateNetwork: boolean): Promise<AnalysisReport> {
    const report = await analyzeService(url, { allowPrivateNetwork }, this.fetcher);
    this.activity.record("analyze", null, `${new URL(url).host}: ${report.error ?? `HTTP ${report.status}`}`, report.error ? "failed" : "ok");
    return report;
  }

  architecture(input: CreateAppInput, frameAllowed: boolean | null, weights: Weights = DEFAULT_WEIGHTS): ArchitectureProposal {
    const req: ArchitectureRequest = {
      url: input.url, apiSpecUrl: input.apiSpecUrl, apiBaseUrl: input.apiBaseUrl, requirements: input.requirements, platforms: input.platforms,
      mode: input.mode, database: input.database, frameAllowed, enhancements: input.enhancements, extraServiceCount: 0
    };
    return proposeArchitecture(req, this.host(), weights);
  }

  /** Steps 1-6 of the workflow: validate input, analyze, evaluate, emit a manifest awaiting approval. */
  async createApp(body: unknown): Promise<{ app: AppView; manifest: ApplicationManifest; issues: ValidationIssue[] }> {
    let input: CreateAppInput;
    try {
      input = parseCreateAppInput(body);
    } catch (error) {
      if (error instanceof InputError) this.activity.record("create", null, error.message, "refused");
      throw error;
    }
    const record: AppRecord = {
      id: slugify(input.name, (id) => this.exists(id) || this.reservedIds.has(id)), name: input.name, createdAt: new Date().toISOString(), updatedAt: "",
      manifestHash: "", approvedHash: null, approvedAt: null, currentBuild: null, lastBuildError: null, builds: [], analysis: null,
      proposal: null as unknown as ArchitectureProposal, apiSkipped: [], quarantine: null, workflow: newWorkflow()
    };
    this.reservedIds.add(record.id);
    try {
      return await this.finishCreate(record, input);
    } finally {
      this.reservedIds.delete(record.id);
    }
  }

  private async finishCreate(record: AppRecord, input: CreateAppInput): Promise<{ app: AppView; manifest: ApplicationManifest; issues: ValidationIssue[] }> {
    setStep(record, "input", "done", input.url ?? input.apiSpecUrl ?? "要件のみ");
    if (input.url) {
      record.analysis = await analyzeService(input.url, { allowPrivateNetwork: input.allowPrivateNetwork }, this.fetcher);
      setStep(record, "analysis", record.analysis.error ? "failed" : "done", record.analysis.error ?? `HTTP ${record.analysis.status}`);
      setStep(record, "terms", record.analysis.termsLinks.length ? "attention" : "skipped",
        record.analysis.termsLinks.length ? `注意: 利用規約の確認は利用者の責任です（処理は続行）: ${record.analysis.termsLinks[0]}` : "規約リンクは見つからなかった。対象サービスの規約は利用者の責任で確認する");
    } else {
      setStep(record, "analysis", "skipped", "URL なし");
      setStep(record, "terms", "skipped", "URL なし");
    }
    let operations: ApiOperation[] = [];
    if (input.apiSpecUrl) {
      try {
        const spec = await this.fetcher(input.apiSpecUrl, { allowPrivateNetwork: input.allowPrivateNetwork, maxBytes: 2 * 1024 * 1024, accept: "application/json" });
        const parsed = parseOpenApi(JSON.parse(spec.body), spec.finalUrl, input.apiBaseUrl);
        operations = parsed.operations;
        record.apiSkipped = parsed.skipped;
        if (!input.apiBaseUrl && parsed.baseUrl) input.apiBaseUrl = parsed.baseUrl;
        setStep(record, "analysis", "done", `API 操作 ${operations.length} 件（除外 ${parsed.skipped.length} 件）`);
      } catch (error) {
        setStep(record, "analysis", "failed", `API 仕様を読めなかった: ${(error as Error).message}`);
      }
    }
    const frameAllowed = record.analysis ? record.analysis.frameEmbedding.allowed : null;
    record.proposal = this.architecture(input, frameAllowed);
    setStep(record, "architecture", record.proposal.verification.ok ? "done" : "failed", `${record.proposal.mode.mode} / ${record.proposal.selected.join(", ")}`);
    setStep(record, "ai-review", "skipped", input.model ? "BYOK モデル連携は Phase 2。決定はローカルルールで行った" : "モデル未設定。ローカルルールで決定");
    const manifest = buildManifest(record.id, input, record.analysis, record.proposal, operations);
    const issues = validateManifest(manifest);
    if (!record.proposal.mode.implemented) issues.push({ path: "mode", message: `${manifest.mode} は設計済みだが、この MVP では生成できない` });
    const databaseFramework = manifest.database.engine === "none" ? undefined : findFramework(manifest.database.engine);
    if (databaseFramework && databaseFramework.generator !== "implemented") {
      issues.push({ path: "database.engine", message: `${databaseFramework.name} は BASE に存在するが、Wrapper の生成器とアプリ単位認可が未導入のため生成できない` });
    }
    record.manifestHash = manifestHash(manifest);
    setStep(record, "manifest", issues.length ? "failed" : "done", issues.length ? `${issues.length} 件の問題` : record.manifestHash.slice(0, 12));
    setStep(record, "approval", "pending", "Manifest の権限・オリジン・公開範囲を確認して承認してください");
    fs.mkdirSync(this.appDir(record.id), { recursive: true, mode: 0o700 });
    this.save(record, manifest);
    this.activity.record("create", record.id, `${manifest.mode} ${manifest.platforms.join(",")}`, "ok");
    return { app: this.view(record, manifest), manifest, issues };
  }

  /** Edit the manifest. Any added permission, origin, secret or exposure drops the approval. */
  updateManifest(id: string, next: ApplicationManifest): { app: AppView; issues: ValidationIssue[]; escalations: PermissionChange[] } {
    const { record } = this.load(id);
    if (next?.id !== id) throw new RefusedError("manifest id cannot change", 400);
    const issues = validateManifest(next);
    if (issues.length) {
      this.activity.record("manifest-update", id, `${issues.length} validation issues`, "refused");
      return { app: this.view(record, this.load(id).manifest), issues, escalations: [] };
    }
    const approved = readJson<ApplicationManifest | null>(path.join(this.appDir(id), "approved-manifest.json"), null);
    const escalations = permissionEscalations(approved, next);
    record.manifestHash = manifestHash(next);
    setStep(record, "manifest", "done", record.manifestHash.slice(0, 12));
    if (escalations.length) setStep(record, "approval", "pending", `再承認が必要: ${escalations.map((e) => e.value).join(", ")}`);
    this.save(record, next);
    this.activity.record("manifest-update", id, escalations.length ? `needs re-approval (${escalations.length} additions)` : "updated", "ok");
    return { app: this.view(record, next), issues, escalations };
  }

  /** The user approves exactly the manifest they saw: the hash must match. */
  approve(id: string, hash: string): AppView {
    const { record, manifest } = this.load(id);
    const issues = validateManifest(manifest);
    if (issues.length) throw new RefusedError(`manifest has ${issues.length} validation issues`, 400);
    if (hash !== record.manifestHash || manifestHash(manifest) !== hash) {
      this.activity.record("approve", id, "hash mismatch", "refused");
      throw new RefusedError("the manifest changed since it was shown; review it again", 409);
    }
    record.approvedHash = hash;
    record.approvedAt = new Date().toISOString();
    writeJsonAtomic(path.join(this.appDir(id), "approved-manifest.json"), manifest);
    setStep(record, "approval", "done", hash.slice(0, 12));
    this.save(record);
    this.activity.record("approve", id, hash.slice(0, 12), "ok");
    return this.view(record, manifest);
  }

  private async secretEnv(manifest: ApplicationManifest, includeBroker = false): Promise<{ env: Record<string, string>; values: string[]; missing: string[] }> {
    const env: Record<string, string> = {};
    const missing: string[] = [];
    for (const s of manifest.secrets) {
      const name = secretEnvName(s);
      if (s.ref.startsWith("env:")) {
        const value = this.env[name];
        if (value) env[name] = value;
        else missing.push(s.ref);
      } else if (s.ref.startsWith("broker:")) {
        if (!includeBroker) continue;
        if (!this.securityAgentClient) missing.push(`${s.ref} (broker unavailable)`);
        else {
          try {
            env[name] = await this.securityAgentClient.useBrokerSecret(s);
          } catch (error) {
            const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "broker-error";
            missing.push(`${s.ref} (${code})`);
          }
        }
      }
    }
    return { env, values: Object.values(env), missing };
  }

  private async defaultBuildCheck(dir: string, manifest: ApplicationManifest): Promise<{ ok: boolean; skipped?: boolean; output: string }> {
    const hasServer = manifest.backend.framework !== "none";
    if (!this.sandboxAvailable()) {
      if (hasServer) return { ok: false, output: "sandbox unavailable: code with a backend is not checked or run outside the sandbox" };
      return { ok: true, skipped: true, output: "sandbox unavailable; static output only, nothing executed" };
    }
    const outputs: string[] = [];
    for (const file of hasServer ? ["server.mjs", "public/shell.js"] : ["public/shell.js"]) {
      const result = await runSandboxed(process.execPath, ["--max-old-space-size=128", "--check", `/work/${file}`], dir);
      if (!result.ran) return { ok: false, output: result.refusedReason ?? "sandbox refused" };
      if (result.exitCode !== 0 || result.timedOut) return { ok: false, output: `${file}: ${result.timedOut ? "timed out" : result.output}` };
      outputs.push(`${file}: syntax ok`);
    }
    return { ok: true, output: outputs.join("\n") };
  }

  /** Steps 8-10. A failed build never replaces the current one, so recovery is automatic. */
  async build(id: string): Promise<{ app: AppView; build: BuildRecord }> {
    if (this.busy.has(id)) throw new RefusedError("a build is already running for this app");
    this.busy.add(id);
    try {
      const { record, manifest } = this.load(id);
      if (record.quarantine) throw new RefusedError(`quarantined: ${record.quarantine.reason}`, 423);
      const hash = manifestHash(manifest);
      if (record.approvedHash !== hash) {
        this.activity.record("build", id, "manifest not approved", "refused");
        throw new RefusedError("approve the current manifest before building", 409);
      }
      const free = fs.statfsSync(this.config.dataDir);
      if (free.bavail * free.bsize < this.config.minFreeBytes) throw new RefusedError("not enough free disk space for a build", 507);
      const buildId = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
      const build: BuildRecord = { id: buildId, at: new Date().toISOString(), ok: false, manifestHash: hash, files: 0, bytes: 0, log: [], findings: [] };
      const buildsDir = path.join(this.appDir(id), "builds");
      const staging = path.join(buildsDir, `.staging-${buildId}`);
      const fail = (step: string, message: string) => {
        build.log.push(`failed: ${message}`);
        setStep(record, step, "failed", message);
        record.lastBuildError = message;
      };
      try {
        const files = generateApp(manifest, { frameAllowed: record.analysis?.frameEmbedding.allowed ?? null });
        build.files = Object.keys(files).length;
        build.log.push(`generated ${build.files} files`);
        setStep(record, "generate", "done", `${build.files} files`);
        const secrets = await this.secretEnv(manifest);
        build.findings = scanGenerated(manifest, files, secrets.values);
        const blocking = build.findings.filter((f) => f.severity === "block");
        if (blocking.length) fail("security", `${blocking.length} blocking findings: ${blocking[0].rule} ${blocking[0].message}`);
        else {
          setStep(record, "security", "done", `${build.findings.length} findings, none blocking`);
          fs.rmSync(staging, { recursive: true, force: true });
          writeFiles(staging, files);
          const check = await this.buildCheck(staging, manifest);
          build.log.push(...check.output.split("\n").filter(Boolean));
          if (!check.ok) fail("build", check.output.split("\n")[0]);
          else {
            fs.renameSync(staging, path.join(buildsDir, buildId));
            build.ok = true;
            build.bytes = directorySize(path.join(buildsDir, buildId));
            record.currentBuild = buildId;
            record.lastBuildError = null;
            setStep(record, "build", check.skipped ? "skipped" : "done", check.skipped ? check.output : `${build.bytes} bytes`);
          }
        }
      } catch (error) {
        if (!(error instanceof GenerationError)) throw error;
        fail("generate", error.message);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      const history = [build, ...record.builds];
      record.builds = history.slice(0, 20);
      const current = history.find((b) => b.id === record.currentBuild);
      if (current && !record.builds.includes(current)) record.builds.push(current);
      // A quarantine or artifact written while this build ran must survive the save below.
      const stored = this.load(id).record;
      record.quarantine = stored.quarantine;
      record.artifacts = stored.artifacts;
      this.pruneBuilds(record);
      this.save(record);
      this.activity.record("build", id, build.ok ? `${buildId} ok` : `${buildId}: ${record.lastBuildError}`, build.ok ? "ok" : "failed");
      return { app: this.view(record, manifest), build };
    } finally {
      this.busy.delete(id);
    }
  }

  private pruneBuilds(record: AppRecord): void {
    const dir = path.join(this.appDir(record.id), "builds");
    if (!fs.existsSync(dir)) return;
    const keep = new Set(record.builds.filter((b) => b.ok).slice(0, this.config.maxBuildsKept).map((b) => b.id));
    if (record.currentBuild) keep.add(record.currentBuild);
    const serving = this.runningBuild.get(record.id);
    if (serving && this.deployer.get(record.id)) keep.add(serving);
    for (const name of fs.readdirSync(dir)) if (!keep.has(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }

  rollback(id: string, buildId: string): AppView {
    const { record, manifest } = this.load(id);
    const target = record.builds.find((b) => b.id === buildId && b.ok);
    if (!target || !fs.existsSync(path.join(this.appDir(id), "builds", buildId))) throw new RefusedError("build not found or not retained", 404);
    if (target.manifestHash !== record.approvedHash) throw new RefusedError("that build was made from a different manifest; approve that manifest first", 409);
    record.currentBuild = buildId;
    this.save(record);
    this.activity.record("rollback", id, buildId, "ok");
    return this.view(record, manifest);
  }

  async start(id: string): Promise<AppView> {
    const { record, manifest } = this.load(id);
    if (record.quarantine) throw new RefusedError(`quarantined: ${record.quarantine.reason}`, 423);
    if (!record.currentBuild) throw new RefusedError("build the app first", 409);
    const build = record.builds.find((b) => b.id === record.currentBuild);
    if (!build || build.manifestHash !== record.approvedHash) throw new RefusedError("the current build does not match the approved manifest; rebuild", 409);
    const builtManifest = readJson<ApplicationManifest | null>(path.join(this.appDir(id), "builds", record.currentBuild, "wrapper.manifest.json"), null);
    if (!builtManifest || manifestHash(builtManifest) !== record.approvedHash) throw new RefusedError("build output was modified after approval; rebuild", 409);
    const secrets = await this.secretEnv(builtManifest, true);
    if (secrets.missing.length) throw new RefusedError(`secret not configured: ${secrets.missing.join(", ")}`, 412);
    const dir = this.appDir(id);
    fs.mkdirSync(path.join(dir, "logs"), { recursive: true, mode: 0o700 });
    try {
      const running = await this.deployer.start(builtManifest, path.join(dir, "builds", record.currentBuild), path.join(dir, "data"), path.join(dir, "logs", "app.log"), secrets.env);
      this.runningBuild.set(id, record.currentBuild);
      setStep(record, "deploy", "done", running.url);
      const smoke = await fetch(running.url, { signal: AbortSignal.timeout(5000) }).then((r) => r.status).catch(() => 0);
      setStep(record, "smoke", smoke === 200 ? "done" : "failed", smoke === 200 ? "GET / 200" : `GET / ${smoke || "no response"}`);
      this.activity.record("start", id, running.url, "ok");
    } catch (error) {
      if (!(error instanceof DeployRefusedError)) throw error;
      setStep(record, "deploy", "failed", error.message);
      this.save(record);
      this.activity.record("start", id, error.message, "refused");
      throw new RefusedError(error.message, 409);
    }
    this.save(record);
    return this.view(record, manifest);
  }

  async stop(id: string): Promise<AppView> {
    const { record, manifest } = this.load(id);
    const stopped = await this.deployer.stop(id);
    this.activity.record("stop", id, stopped ? "stopped" : "was not running", "ok");
    return this.view(record, manifest);
  }

  async restart(id: string): Promise<AppView> {
    await this.deployer.stop(id);
    return this.start(id);
  }

  logs(id: string, lines = 200): string[] {
    const file = path.join(this.appDir(id), "logs", "app.log");
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-lines);
  }

  sourceFiles(id: string): { build: string | null; files: string[] } {
    const { record } = this.load(id);
    if (!record.currentBuild) return { build: null, files: [] };
    return { build: record.currentBuild, files: listFiles(path.join(this.appDir(id), "builds", record.currentBuild)) };
  }

  async quarantine(id: string, reason: string): Promise<AppView> {
    const { record, manifest } = this.load(id);
    await this.deployer.stop(id);
    record.quarantine = { reason: reason.slice(0, 200) || "manual", at: new Date().toISOString() };
    this.save(record);
    this.activity.record("quarantine", id, record.quarantine.reason, "ok");
    return this.view(record, manifest);
  }

  release(id: string): AppView {
    const { record, manifest } = this.load(id);
    record.quarantine = null;
    this.save(record);
    this.activity.record("release", id, "quarantine lifted", "ok");
    return this.view(record, manifest);
  }

  private exportsDir(): string {
    const dir = path.join(this.config.dataDir, "exports");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Source Code Export: the full generated project plus the manifest and license notes, as tar.gz. */
  exportSource(id: string): { file: string; name: string; bytes: number; files: number } {
    const { record } = this.load(id);
    if (!record.currentBuild) throw new RefusedError("build the app first", 409);
    const root = path.join(this.appDir(id), "builds", record.currentBuild);
    const files = listFiles(root);
    const entries = files.map((rel) => ({ path: `${id}/${rel}`, content: fs.readFileSync(path.join(root, rel)) }));
    const name = `${id}-${record.currentBuild}-source.tar.gz`;
    const file = path.join(this.exportsDir(), name);
    const data = createTarGz(entries);
    fs.writeFileSync(file, data, { mode: 0o600 });
    setStep(record, "export", "done", name);
    this.save(record);
    this.activity.record("export", id, `${name} (${files.length} files)`, "ok");
    return { file, name, bytes: data.length, files: files.length };
  }

  /** Backup of manifest, record and app data (not builds, which are reproducible). */
  backup(id: string): { file: string; name: string; bytes: number } {
    const dir = this.appDir(id);
    this.load(id);
    const entries = ["app.json", "manifest.json", "approved-manifest.json"].filter((f) => fs.existsSync(path.join(dir, f))).map((f) => ({ path: `${id}/${f}`, content: fs.readFileSync(path.join(dir, f)) }));
    for (const rel of listFiles(path.join(dir, "data"))) entries.push({ path: `${id}/data/${rel}`, content: fs.readFileSync(path.join(dir, "data", rel)) });
    const name = `${id}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-backup.tar.gz`;
    const file = path.join(this.exportsDir(), name);
    const data = createTarGz(entries);
    fs.writeFileSync(file, data, { mode: 0o600 });
    this.activity.record("backup", id, name, "ok");
    return { file, name, bytes: data.length };
  }

  /**
   * Debug APK from the approved build's Android project. Gradle runs in bubblewrap: the project copy is the only
   * writable tree besides the Gradle/Android caches, the SDK is read-only, and the network is used for Maven downloads.
   */
  async buildApk(id: string): Promise<{ app: AppView; artifact: ArtifactRecord }> {
    const { record, manifest } = this.load(id);
    if (record.quarantine) throw new RefusedError(`quarantined: ${record.quarantine.reason}`, 423);
    if (!record.currentBuild) throw new RefusedError("build the app first", 409);
    const build = record.builds.find((b) => b.id === record.currentBuild);
    if (!build || build.manifestHash !== record.approvedHash) throw new RefusedError("the current build does not match the approved manifest; rebuild", 409);
    const project = path.join(this.appDir(id), "builds", record.currentBuild, "mobile", "android");
    if (!fs.existsSync(project)) throw new RefusedError("this build has no Android project; add the Android platform and rebuild", 409);
    const toolchain = androidToolchain();
    if (toolchain.missing.length) throw new RefusedError(`APK cannot be built on this host: missing ${toolchain.missing.join(", ")}`, 412);
    if (this.busy.has(id)) throw new RefusedError("another operation is running for this app", 409);
    this.busy.add(id);
    const work = path.join(this.appDir(id), "work", `android-${Date.now()}`);
    try {
      fs.mkdirSync(path.dirname(work), { recursive: true, mode: 0o700 });
      fs.cpSync(project, work, { recursive: true });
      const gradleHome = path.join(this.config.dataDir, "cache", "gradle");
      const androidUser = path.join(this.config.dataDir, "cache", "android-user");
      for (const d of [gradleHome, androidUser]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      const gradleRoot = path.dirname(path.dirname(toolchain.gradle!));
      const roBinds = [toolchain.sdk!, gradleRoot, ...(toolchain.javaHome!.startsWith("/usr/") ? [] : [toolchain.javaHome!])];
      const result = await this.apkRunner(toolchain.gradle!, ["--no-daemon", "--console=plain", "assembleDebug"], work,
        { timeoutMs: 20 * 60_000, memoryBytes: 0, cpuSeconds: 4 * 3600, maxOutputBytes: 64 * 1024, maxFileBytes: 1024 ** 3 },
        { writableWork: true, shareNet: true, roBinds, rwBinds: [gradleHome, androidUser],
          env: { JAVA_HOME: toolchain.javaHome!, ANDROID_HOME: toolchain.sdk!, ANDROID_SDK_ROOT: toolchain.sdk!, GRADLE_USER_HOME: gradleHome, ANDROID_USER_HOME: androidUser, PATH: `${toolchain.javaHome}/bin:/usr/bin:/bin`, LANG: "C.UTF-8" } });
      const logDir = path.join(this.appDir(id), "logs");
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(logDir, "apk-build.log"), result.output, { mode: 0o600 });
      const apk = path.join(work, "app", "build", "outputs", "apk", "debug", "app-debug.apk");
      if (!result.ran || result.exitCode !== 0 || !fs.existsSync(apk)) {
        const reason = result.refusedReason ?? (result.timedOut ? "Gradle timed out" : `Gradle failed (exit ${result.exitCode})`);
        const tail = result.output.trim().split("\n").slice(-12).join("\n");
        this.activity.record("apk", id, reason, result.ran ? "failed" : "refused");
        throw new RefusedError(`${reason}${tail ? `\n${tail}` : ""}`, result.ran ? 422 : 412);
      }
      const name = `${id}-${record.currentBuild}-debug.apk`;
      const dest = path.join(this.exportsDir(), name);
      fs.copyFileSync(apk, dest);
      fs.chmodSync(dest, 0o600);
      const artifact: ArtifactRecord = { name, kind: "apk", build: record.currentBuild, at: new Date().toISOString(), bytes: fs.statSync(dest).size, digest: sha256(fs.readFileSync(dest)), mediaType: "application/vnd.android.package-archive", platform: "android", schemaVersion: 1 };
      const latest = this.load(id).record;
      latest.artifacts = [artifact, ...(latest.artifacts ?? []).filter((a) => a.name !== name)].slice(0, 10);
      this.save(latest);
      this.activity.record("apk", id, `${name} (${artifact.bytes} bytes)`, "ok");
      return { app: this.view(latest, manifest), artifact };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
      this.busy.delete(id);
    }
  }

  /** iOS Xcode project (plus GitHub Actions / Codemagic / own-Mac build configs) as tar.gz; the IPA is built on macOS. */
  exportIos(id: string): { app: AppView; artifact: ArtifactRecord } {
    const { record, manifest } = this.load(id);
    if (record.quarantine) throw new RefusedError(`quarantined: ${record.quarantine.reason}`, 423);
    if (!record.currentBuild) throw new RefusedError("build the app first", 409);
    const build = record.builds.find((b) => b.id === record.currentBuild);
    if (!build || build.manifestHash !== record.approvedHash) throw new RefusedError("the current build does not match the approved manifest; rebuild", 409);
    const root = path.join(this.appDir(id), "builds", record.currentBuild, "mobile", "ios");
    if (!fs.existsSync(root)) throw new RefusedError("this build has no iOS project; add the iOS platform and rebuild", 409);
    const entries = listFiles(root).map((rel) => ({ path: `${id}/mobile/ios/${rel}`, content: fs.readFileSync(path.join(root, rel)), mode: rel.endsWith(".sh") ? 0o755 : undefined }));
    const name = `${id}-${record.currentBuild}-ios.tar.gz`;
    const data = createTarGz(entries);
    fs.writeFileSync(path.join(this.exportsDir(), name), data, { mode: 0o600 });
    const artifact: ArtifactRecord = { name, kind: "ios-project", build: record.currentBuild, at: new Date().toISOString(), bytes: data.length, digest: sha256(data), mediaType: "application/gzip", platform: "ios", schemaVersion: 1 };
    record.artifacts = [artifact, ...(record.artifacts ?? []).filter((a) => a.name !== name)].slice(0, 10);
    this.save(record);
    this.activity.record("ios-export", id, `${name} (${entries.length} files)`, "ok");
    return { app: this.view(record, manifest), artifact };
  }

  exportFile(name: string): string {
    if (!/^[a-z0-9-]+-((source|backup|ios)\.tar\.gz|debug\.apk)$/.test(name)) throw new RefusedError("invalid export name", 400);
    const file = resolveInside(this.exportsDir(), name);
    if (!fs.existsSync(file)) throw new RefusedError("export not found", 404);
    return file;
  }

  /** Deleting the app and deleting its data are separate; both need the app id typed as confirmation. */
  async deleteApp(id: string, confirm: string, deleteData: boolean): Promise<{ deleted: string; dataKeptAt: string | null }> {
    this.load(id);
    if (confirm !== id) {
      this.activity.record("delete", id, "confirmation mismatch", "refused");
      throw new RefusedError("type the app id to confirm deletion", 400);
    }
    await this.deployer.stop(id);
    const dir = this.appDir(id);
    let dataKeptAt: string | null = null;
    const data = path.join(dir, "data");
    if (!deleteData && fs.existsSync(data) && fs.readdirSync(data).length) {
      const retained = path.join(this.config.dataDir, "retained");
      fs.mkdirSync(retained, { recursive: true, mode: 0o700 });
      dataKeptAt = path.join(retained, `${id}-${Date.now()}`);
      fs.renameSync(data, dataKeptAt);
      fs.copyFileSync(path.join(dir, "manifest.json"), path.join(dataKeptAt, "manifest.json"));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    this.activity.record("delete", id, deleteData ? "app and data deleted" : `app deleted, data kept at ${dataKeptAt ?? "(no data)"}`, "ok");
    return { deleted: id, dataKeptAt };
  }

  overview() {
    const apps = this.listApps();
    const free = fs.statfsSync(this.config.dataDir);
    return {
      apps: apps.length,
      running: apps.filter((a) => a.status === "running").length,
      awaitingApproval: apps.filter((a) => a.status === "awaiting-approval" || a.status === "needs-reapproval").length,
      quarantined: apps.filter((a) => a.status === "quarantined").length,
      failedBuilds: apps.filter((a) => a.lastBuildError).length,
      storage: { usedBytes: directorySize(this.config.dataDir), freeBytes: free.bavail * free.bsize },
      host: this.host(),
      recent: this.activity.list(10)
    };
  }

  async shutdown(): Promise<void> {
    await this.deployer.stopAll();
  }
}
