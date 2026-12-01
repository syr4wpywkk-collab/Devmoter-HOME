import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  hasSecretLikeKey,
  validateModuleIntegrationManifest,
  type ModuleIntegrationManifest
} from "@devmoter/contracts";
import {
  catalogModules,
  validateDefinitionManifestConsistency,
  validateDependencyVersions,
  validateModuleDependencyGraph,
  type ModuleDefinition
} from "@devmoter/module-registry";

export type QaSeverity = "blocker" | "warning" | "info";

export interface QaIssue {
  severity: QaSeverity;
  code: string;
  message: string;
  module?: string;
  path?: string;
}

export interface ModuleAudit {
  id: string;
  directory: string;
  kind: string;
  registryVersion: string | null;
  manifest: "valid" | "invalid" | "missing";
  manifestVersion: string | null;
  consistent: boolean | null;
  issueCount: number;
}

export interface ProvenanceAudit {
  module: string;
  sourceRow: boolean;
  origin: "upstream-snapshot" | "first-party-in-tree" | null;
  repository: string | null;
  commit: string | null;
  notices: string[];
  missingNotices: string[];
}

export interface ArchitectureAudit {
  host: string;
  arm64CiConfigured: boolean;
  integrationCiActive: boolean;
  integrationCiTemplateConfigured: boolean;
  platformSensitiveDependencies: string[];
  notes: string[];
}

export interface IntegrationAuditReport {
  schemaVersion: 1;
  generatedAt: string;
  root: string;
  requireManifests: boolean;
  modules: ModuleAudit[];
  provenance: ProvenanceAudit[];
  architecture: ArchitectureAudit;
  issues: QaIssue[];
  counts: Record<QaSeverity, number> & { total: number };
}

export interface AuditOptions {
  root: string;
  requireManifests?: boolean;
  now?: () => Date;
}

const issue = (severity: QaSeverity, code: string, message: string, module?: string, path?: string): QaIssue => ({
  severity,
  code,
  message,
  ...(module ? { module } : {}),
  ...(path ? { path } : {})
});

function parseCargoWorkspaceVersion(toml: string): string | null {
  let inWorkspacePackage = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inWorkspacePackage = line === "[workspace.package]";
      continue;
    }
    const match = inWorkspacePackage ? /^version\s*=\s*"([^"]+)"/.exec(line) : null;
    if (match) return match[1] ?? null;
  }
  return null;
}

async function readRegistryVersion(root: string, definition: ModuleDefinition): Promise<string | null> {
  if (!definition.versionSource) return null;
  const file = path.join(root, definition.directory, definition.versionSource.file);
  try {
    const text = await readFile(file, "utf8");
    if (definition.versionSource.type === "package-json") {
      const version = (JSON.parse(text) as { version?: unknown }).version;
      return typeof version === "string" ? version : null;
    }
    return parseCargoWorkspaceVersion(text);
  } catch {
    return null;
  }
}

function adoptionSeverity(requireManifests: boolean): QaSeverity {
  return requireManifests ? "blocker" : "warning";
}

function auditManifestContent(
  definition: ModuleDefinition,
  manifest: ModuleIntegrationManifest,
  issues: QaIssue[]
): void {
  for (const capability of manifest.capabilities) {
    const endpointExtensions = (capability as unknown as { endpoints?: unknown }).endpoints;
    if ((capability.status === "planned" || capability.status === "not-integrated") && Array.isArray(endpointExtensions) && endpointExtensions.length > 0) {
      issues.push(issue(
        "blocker",
        "unimplemented-capability-endpoint",
        `capability ${capability.id} is ${capability.status} but advertises a callable endpoint`,
        definition.id,
        `capabilities.${capability.id}.endpoints`
      ));
    }
    if (hasSecretLikeKey(capability, /pass(word)?|secret|token|api[_-]?key|cookie|private[_-]?key|recovery[_-]?key/i)) {
      issues.push(issue("blocker", "secret-field", `capability ${capability.id} contains a secret-looking field`, definition.id, `capabilities.${capability.id}`));
    }
  }
  const capabilitiesAuth = manifest.endpoints?.capabilities?.auth.scheme;
  if (capabilitiesAuth === "none") {
    issues.push(issue(
      "info",
      "public-capability-discovery",
      "capability discovery is unauthenticated; it must remain metadata-only and operator-safe",
      definition.id,
      "endpoints.capabilities.auth"
    ));
  }
  if (manifest.boundary.inbound !== "loopback" && manifest.boundary.inbound !== "none") {
    issues.push(issue("blocker", "inbound-not-loopback", `inbound boundary is ${manifest.boundary.inbound}`, definition.id, "boundary.inbound"));
  }
}

async function auditOneModule(root: string, definition: ModuleDefinition, requireManifests: boolean, issues: QaIssue[], manifests: Map<string, ModuleIntegrationManifest>): Promise<ModuleAudit> {
  const registryVersion = await readRegistryVersion(root, definition);
  const file = path.join(root, definition.directory, "devmoter.module.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    const severity = adoptionSeverity(requireManifests);
    issues.push(issue(severity, "manifest-missing", "module-owned devmoter.module.json is missing", definition.id, `${definition.directory}/devmoter.module.json`));
    return { id: definition.id, directory: definition.directory, kind: definition.kind, registryVersion, manifest: "missing", manifestVersion: null, consistent: null, issueCount: 1 };
  }
  if (Buffer.byteLength(text, "utf8") > 128 * 1024) {
    issues.push(issue("blocker", "manifest-too-large", "manifest exceeds the 128 KiB integration QA ceiling", definition.id, `${definition.directory}/devmoter.module.json`));
    return { id: definition.id, directory: definition.directory, kind: definition.kind, registryVersion, manifest: "invalid", manifestVersion: null, consistent: false, issueCount: 1 };
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    issues.push(issue("blocker", "manifest-invalid-json", "manifest is not valid JSON", definition.id, `${definition.directory}/devmoter.module.json`));
    return { id: definition.id, directory: definition.directory, kind: definition.kind, registryVersion, manifest: "invalid", manifestVersion: null, consistent: false, issueCount: 1 };
  }

  const before = issues.length;
  const validation = validateModuleIntegrationManifest(value);
  if (validation.length > 0) {
    for (const item of validation.slice(0, 8)) {
      issues.push(issue(adoptionSeverity(requireManifests), "manifest-invalid", item.message, definition.id, item.path));
    }
    return { id: definition.id, directory: definition.directory, kind: definition.kind, registryVersion, manifest: "invalid", manifestVersion: null, consistent: false, issueCount: issues.length - before };
  }

  const manifest = value as ModuleIntegrationManifest;
  manifests.set(definition.id, manifest);
  auditManifestContent(definition, manifest, issues);
  const consistency = validateDefinitionManifestConsistency(definition, manifest);
  for (const item of consistency) {
    issues.push(issue(adoptionSeverity(requireManifests), "registry-manifest-drift", item.message, definition.id, item.path));
  }
  if (registryVersion && manifest.version !== registryVersion) {
    issues.push(issue("warning", "version-mismatch", `registry-visible version ${registryVersion} differs from manifest version ${manifest.version}`, definition.id, "version"));
  }
  return {
    id: definition.id,
    directory: definition.directory,
    kind: definition.kind,
    registryVersion,
    manifest: "valid",
    manifestVersion: manifest.version,
    consistent: consistency.length === 0,
    issueCount: issues.length - before
  };
}

const EXPECTED_SOURCES = ["fast", "base", "office", "math-engine", "security-agent", "devagent"] as const;
const NOTICE_CANDIDATES: Record<string, string[]> = {
  fast: ["modules/fast/LICENSE", "modules/fast/THIRD_PARTY_NOTICES.md"],
  base: ["modules/base/engines/UPSTREAM.md"],
  office: ["modules/office/LICENSE"],
  "math-engine": ["modules/math-engine/LICENSE"],
  "security-agent": ["modules/security-agent/upstream/ast-grep/LICENSE"],
  devagent: ["modules/devagent/LICENSE"],
  wrapper: ["modules/wrapper/PROVENANCE.json", "modules/wrapper/docs/OSS_LICENSES.md"]
};

async function auditProvenance(root: string, issues: QaIssue[]): Promise<ProvenanceAudit[]> {
  const file = path.join(root, "modules/SOURCES.tsv");
  let rows = new Map<string, { repository: string; commit: string }>();
  try {
    const text = await readFile(file, "utf8");
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (index === 0 || !line.trim()) continue;
      const [module, repository, , commit] = line.split("\t");
      if (module && repository && commit) rows.set(module, { repository, commit });
    }
  } catch {
    issues.push(issue("blocker", "sources-missing", "modules/SOURCES.tsv is missing or unreadable", undefined, "modules/SOURCES.tsv"));
  }

  let wrapperFirstParty = false;
  try {
    const value = JSON.parse(await readFile(path.join(root, "modules/wrapper/PROVENANCE.json"), "utf8")) as {
      schemaVersion?: unknown; module?: unknown; origin?: unknown; repository?: unknown; path?: unknown; upstreamSnapshot?: unknown;
    };
    wrapperFirstParty = value.schemaVersion === 1 && value.module === "wrapper" && value.origin === "first-party-in-tree" &&
      value.repository === "https://github.com/syr4wpywkk-collab/Devmoter-HOME.git" && value.path === "modules/wrapper" && value.upstreamSnapshot === null;
    if (!wrapperFirstParty) throw new Error("unexpected first-party provenance fields");
  } catch {
    issues.push(issue("blocker", "wrapper-provenance-invalid", "modules/wrapper/PROVENANCE.json is missing or does not truthfully record wrapper as first-party in-tree source", "wrapper", "modules/wrapper/PROVENANCE.json"));
  }

  const modules = [...new Set([...EXPECTED_SOURCES, "wrapper"])];
  return modules.map((module) => {
    const row = rows.get(module) ?? null;
    const firstParty = module === "wrapper" && wrapperFirstParty && !row;
    if (!row && !firstParty) {
      issues.push(issue("blocker", "source-row-missing", `modules/SOURCES.tsv has no upstream provenance row for ${module}${module === "wrapper" ? " and no valid first-party provenance record" : ""}`, module, "modules/SOURCES.tsv"));
    }
    if (row && !/^[0-9a-f]{40}$/i.test(row.commit)) {
      issues.push(issue("blocker", "source-commit-invalid", `provenance commit for ${module} is not a full hex commit id`, module, "modules/SOURCES.tsv"));
    }
    const candidates = NOTICE_CANDIDATES[module] ?? [];
    const notices = candidates.filter((candidate) => existsSync(path.join(root, candidate)));
    const missingNotices = candidates.filter((candidate) => !notices.includes(candidate));
    if (candidates.length > 0 && notices.length === 0) {
      issues.push(issue("warning", "license-provenance-missing", "no expected license/provenance file was found for an upstream-bearing module", module));
    }
    return {
      module,
      sourceRow: !!row || firstParty,
      origin: row ? "upstream-snapshot" : firstParty ? "first-party-in-tree" : null,
      repository: row?.repository ?? (firstParty ? "https://github.com/syr4wpywkk-collab/Devmoter-HOME.git" : null),
      commit: row?.commit ?? null,
      notices,
      missingNotices
    };
  });
}

function auditDuplication(root: string, issues: QaIssue[]): void {
  const duplicates = [
    ["modules/fast/base", "modules/base"],
    ["modules/fast/math-engine", "modules/math-engine"]
  ] as const;
  for (const [copy, canonical] of duplicates) {
    if (existsSync(path.join(root, copy)) && existsSync(path.join(root, canonical))) {
      issues.push(issue("warning", "duplicated-source-tree", `${copy} duplicates or shadows the canonical ${canonical} tree; final integration must account for this legacy copy`, undefined, copy));
    }
  }
}

const INTEGRATION_SECRET_SCAN_FILES = [
  "packages/contracts/INTEGRATION.md",
  "apps/agent/devmoter.module.json",
  "modules/fast/devmoter.module.json",
  "modules/base/devmoter.module.json",
  "modules/office/devmoter.module.json",
  "modules/math-engine/devmoter.module.json",
  "modules/wrapper/devmoter.module.json",
  "modules/security-agent/devmoter.module.json",
  "modules/fast/server/home-integration.mjs",
  "modules/fast/server/home-integration-contract.mjs",
  "modules/fast/server/security-agent-gate.mjs",
  "modules/base/src/integration/reports.ts",
  "modules/wrapper/src/integration/reports.ts",
  "modules/security-agent/agent/src/integration.rs",
  "apps/home/server/module-integration.ts",
  "apps/home/server/integration-http.ts",
  "apps/home/server/module-events.ts",
  "apps/home/server/service-token.ts"
];

const SECRET_VALUE_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH |)?PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/
];

function looksLikeExample(value: string): boolean {
  // Match the detected literal itself, never adjacent variable names or comments.
  return /^(?:sk-|ghp_|github_pat_|xox[baprs]-)?(?:x{20,}|0{20,}|(?:example|placeholder|dummy|redacted)[-_]+(?:x{8,}|0{8,}))$/i.test(value);
}

async function auditSecretPatterns(root: string, issues: QaIssue[]): Promise<void> {
  for (const relative of INTEGRATION_SECRET_SCAN_FILES) {
    let text: string;
    try {
      text = await readFile(path.join(root, relative), "utf8");
    } catch {
      continue;
    }
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (SECRET_VALUE_PATTERNS.some(pattern => [...line.matchAll(new RegExp(pattern.source, pattern.flags + "g"))].some(match => !looksLikeExample(match[0])))) {
        issues.push(issue("blocker", "secret-value-pattern", "integration surface contains a secret-shaped literal", undefined, `${relative}:${index + 1}`));
      }
    }
  }
}

async function auditArchitecture(root: string): Promise<ArchitectureAudit> {
  const securityWorkflow = await readFile(path.join(root, ".github/workflows/security-agent.yml"), "utf8").catch(() => "");
  const integrationWorkflow = await readFile(path.join(root, ".github/workflows/integration-qa.yml"), "utf8").catch(() => "");
  const integrationTemplate = await readFile(path.join(root, "docs/qa/integration-ci-workflow.yml"), "utf8").catch(() => "");
  const integrationMatrixPresent = (text: string) => text.includes("ubuntu-24.04") && text.includes("ubuntu-24.04-arm") && text.includes("npm run check");
  const platformSensitiveDependencies = new Set<string>();
  for (const manifest of ["modules/fast/package.json", "apps/agent/package.json", "modules/base/package.json", "modules/wrapper/package.json"]) {
    try {
      const value = JSON.parse(await readFile(path.join(root, manifest), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      for (const name of Object.keys({ ...(value.dependencies ?? {}), ...(value.devDependencies ?? {}) })) {
        if (/^(node-pty|esbuild|playwright|@playwright\/test|better-sqlite3|sharp|canvas)$/.test(name)) platformSensitiveDependencies.add(name);
      }
    } catch {
      // Missing optional module trees are reported by the manifest audit, not here.
    }
  }
  return {
    host: process.arch,
    arm64CiConfigured: securityWorkflow.includes("ubuntu-24.04-arm"),
    integrationCiActive: integrationMatrixPresent(integrationWorkflow),
    integrationCiTemplateConfigured: integrationMatrixPresent(integrationTemplate),
    platformSensitiveDependencies: [...platformSensitiveDependencies].sort(),
    notes: [
      "Static architecture audit is an inventory only. Executable ARM64/x86_64 evidence must come from CI runners or real hardware.",
      "TypeScript-only integration code is architecture-neutral; native and downloaded toolchains require runner coverage.",
      "docs/qa/integration-ci-workflow.yml is a prepared template only; it produces no CI evidence until installed under .github/workflows/."
    ]
  };
}

export async function auditIntegrationRepository(options: AuditOptions): Promise<IntegrationAuditReport> {
  const root = path.resolve(options.root);
  const requireManifests = options.requireManifests ?? false;
  const issues: QaIssue[] = [];
  const modules: ModuleAudit[] = [];
  const manifests = new Map<string, ModuleIntegrationManifest>();
  for (const definition of catalogModules) {
    modules.push(await auditOneModule(root, definition, requireManifests, issues, manifests));
  }

  const declaredDefinitions = catalogModules.map(definition => {
    const manifest = manifests.get(definition.id);
    if (!manifest) return { ...definition, dependencies: [] };
    return {
      ...definition,
      dependencies: manifest.dependencies,
      capabilities: manifest.capabilities.map(capability => ({
        id: capability.id,
        status: capability.status,
        label: definition.capabilities.find(item => item.id === capability.id)?.label ?? { ja: capability.id, en: capability.id }
      }))
    };
  });
  const versions = Object.fromEntries(modules.map((module) => [module.id, module.manifestVersion ?? module.registryVersion ?? undefined]));
  const graphIssues = [...validateModuleDependencyGraph(catalogModules), ...validateModuleDependencyGraph(declaredDefinitions)];
  const versionIssues = [...validateDependencyVersions(catalogModules, versions), ...validateDependencyVersions(declaredDefinitions, versions)];
  const seenDependencies = new Set<string>();
  for (const item of [...graphIssues, ...versionIssues]) {
    const key = JSON.stringify([item.code, item.module, item.dependency, item.message]);
    if (seenDependencies.has(key)) continue;
    seenDependencies.add(key);
    const versionIssue = item.code === "missing-version" || item.code === "unsatisfied-version";
    issues.push(issue(versionIssue && item.optional ? "warning" : "blocker", `dependency-${item.code}`, item.message, item.module, item.dependency));
  }

  const provenance = await auditProvenance(root, issues);
  auditDuplication(root, issues);
  await auditSecretPatterns(root, issues);
  const architecture = await auditArchitecture(root);
  if (!architecture.arm64CiConfigured) {
    issues.push(issue("warning", "arm64-ci-missing", "the pre-existing Security Agent workflow does not advertise an ARM64 runner", undefined, ".github/workflows/security-agent.yml"));
  }
  if (!architecture.integrationCiActive) {
    issues.push(issue(
      "warning",
      "arm64-integration-ci-inactive",
      architecture.integrationCiTemplateConfigured
        ? "the x86_64/ARM64 integration CI workflow is prepared as a template but is not active under .github/workflows/"
        : "no x86_64/ARM64 integration CI workflow is active or prepared",
      undefined,
      architecture.integrationCiTemplateConfigured ? "docs/qa/integration-ci-workflow.yml" : ".github/workflows/integration-qa.yml"
    ));
  }

  const counts = { blocker: 0, warning: 0, info: 0, total: 0 };
  for (const item of issues) {
    counts[item.severity] += 1;
    counts.total += 1;
  }
  return {
    schemaVersion: 1,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    root,
    requireManifests,
    modules,
    provenance,
    architecture,
    issues,
    counts
  };
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function formatAuditMarkdown(report: IntegrationAuditReport): string {
  const lines = [
    "# Integration QA static audit",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Root: \`${report.root}\``,
    `- Manifest adoption required: ${report.requireManifests ? "yes" : "no"}`,
    `- Issues: ${report.counts.blocker} blocker(s), ${report.counts.warning} warning(s), ${report.counts.info} info`,
    "",
    "## Module manifests",
    "",
    "| Module | Kind | Registry version | Manifest | Manifest version | Consistent | Issues |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  ];
  for (const module of report.modules) {
    lines.push(`| ${module.id} | ${module.kind} | ${module.registryVersion ?? "unknown"} | ${module.manifest} | ${module.manifestVersion ?? "-"} | ${module.consistent === null ? "-" : module.consistent} | ${module.issueCount} |`);
  }
  lines.push("", "## Findings", "");
  if (report.issues.length === 0) lines.push("No findings.");
  for (const item of report.issues) {
    lines.push(`- **${item.severity}** \`${item.code}\`${item.module ? ` (${item.module})` : ""}: ${escapeCell(item.message)}${item.path ? ` — \`${item.path}\`` : ""}`);
  }
  lines.push("", "## Architecture", "");
  lines.push(`- Host architecture during audit: \`${report.architecture.host}\``);
  lines.push(`- ARM64 CI configured in the pre-existing Security Agent workflow: ${report.architecture.arm64CiConfigured ? "yes" : "no"}`);
  lines.push(`- Active x86_64/ARM64 integration CI workflow: ${report.architecture.integrationCiActive ? "yes" : "no"}`);
  lines.push(`- Prepared integration CI template: ${report.architecture.integrationCiTemplateConfigured ? "yes" : "no"}`);
  lines.push(`- Platform-sensitive dependency inventory: ${report.architecture.platformSensitiveDependencies.join(", ") || "none found"}`);
  for (const note of report.architecture.notes) lines.push(`- ${note}`);
  lines.push("", "## Provenance", "");
  for (const row of report.provenance) {
    lines.push(`- ${row.module}: ${row.origin ?? "unknown"} source record ${row.sourceRow ? "present" : "missing"}${row.commit ? `, commit \`${row.commit}\`` : ""}; notices: ${row.notices.join(", ") || "none recorded"}`);
  }
  lines.push("");
  return lines.join("\n");
}
