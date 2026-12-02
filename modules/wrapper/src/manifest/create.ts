import { createHash } from "node:crypto";
import { MANIFEST_SCHEMA_VERSION, findFramework, type ApplicationManifest, type Permission, type SecretReference, type ApiOperation } from "../../../../packages/wrapper-contracts/src/index.ts";
import type { CreateAppInput } from "../input.ts";
import type { AnalysisReport } from "../analyzer/analyze.ts";
import type { ArchitectureProposal } from "../architecture/engine.ts";

export function slugify(name: string, taken: (id: string) => boolean): string {
  let base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30).replace(/-+$/, "");
  if (!base) base = `app-${createHash("sha256").update(name).digest("hex").slice(0, 6)}`;
  if (!/^[a-z]/.test(base)) base = `app-${base}`.replace(/-+$/, "");
  if (base.length < 3) base = `${base}-app`;
  let id = base;
  for (let n = 2; taken(id); n++) id = `${base}-${n}`;
  return id;
}

/** Canonical JSON (sorted keys) so the approval hash is stable. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function manifestHash(manifest: ApplicationManifest): string {
  return createHash("sha256").update(canonicalJson(manifest)).digest("hex");
}

export function buildManifest(id: string, input: CreateAppInput, analysis: AnalysisReport | null, proposal: ArchitectureProposal, operations: ApiOperation[]): ApplicationManifest {
  const mode = proposal.mode.mode;
  const targetUrl = analysis?.finalUrl ?? input.url;
  const origins = new Set<string>(input.allowedOrigins);
  if (targetUrl) origins.add(new URL(targetUrl).origin);
  if (input.apiBaseUrl) origins.add(new URL(input.apiBaseUrl).origin);
  const permissions: Permission[] = [];
  if (origins.size) permissions.push("network:allowed-origins");
  if (proposal.database.engine !== "none") permissions.push("storage:app-local");
  if (input.ui.downloads === "allow") permissions.push("downloads");
  const secrets: SecretReference[] = [];
  if (input.apiSecret) {
    const broker = input.apiSecret.ref.startsWith("broker:") && input.apiSecret.secretId && input.apiSecret.destination && input.apiSecret.operation
      ? { secretId: input.apiSecret.secretId, destination: input.apiSecret.destination, operation: input.apiSecret.operation }
      : undefined;
    secrets.push({ id: "api", ref: input.apiSecret.ref, purpose: "API Native gateway authentication", header: input.apiSecret.header, scheme: input.apiSecret.scheme, ...(broker ? { broker } : {}) });
    permissions.push("secrets:gateway");
  }
  const deps = [proposal.frontend, ...proposal.selected, proposal.backend.framework, proposal.database.engine]
    .filter((d) => d !== "none")
    .map((d) => findFramework(d))
    .filter((f) => f !== undefined)
    .map((f) => ({ name: f.name, version: f.version ?? "not vendored; resolved when that planned generator is implemented", license: f.license, source: f.source }));
  const shortcuts = (analysis?.navigationLinks ?? []).slice(0, 4).map((l) => ({ name: l.text.slice(0, 40), url: l.href }));
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    id,
    name: input.name,
    version: "0.1.0",
    mode,
    target: { url: mode === "api-native" ? null : targetUrl, apiBaseUrl: input.apiBaseUrl, apiSpecUrl: input.apiSpecUrl, operations },
    platforms: proposal.selected,
    frontend: { framework: proposal.frontend },
    backend: proposal.backend,
    database: proposal.database,
    permissions,
    network: { allowedOrigins: [...origins].sort(), exposure: "loopback" },
    filesystem: { scope: proposal.database.engine !== "none" ? "app-data" : "none" },
    ai: input.model,
    secrets,
    ui: {
      themeColor: input.ui.themeColor ?? analysis?.themeColor ?? "#191f1c",
      backgroundColor: "#191f1c",
      window: { width: input.ui.width ?? 1200, height: input.ui.height ?? 800 },
      splash: input.ui.splash ?? false,
      navigation: true,
      externalLinks: input.ui.externalLinks ?? "open-browser",
      downloads: input.ui.downloads ?? "block",
      shortcuts: mode === "enhanced-wrapper" || mode === "simple-wrapper" ? shortcuts.filter((s) => origins.has(new URL(s.url).origin)) : [],
      icon: null
    },
    build: { method: "static", targets: proposal.selected },
    deploy: { method: "local", host: "127.0.0.1" },
    license: { app: "生成したソースコードは利用者に帰属します", notices: targetUrl ? [`表示するコンテンツの権利は ${new URL(targetUrl).host} とその権利者に帰属し、同サービスの利用規約が適用されます`] : [] },
    dependencies: deps,
    security: { sandbox: "required", webviewPrivilegedIpc: false, contentIsUntrusted: true }
  };
}
