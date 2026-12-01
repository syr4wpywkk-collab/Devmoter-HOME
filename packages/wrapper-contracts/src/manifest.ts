// Application Manifest: the contract every generated app carries. Generation,
// permission setup, build, start, update and delete all read it, and the
// Wrapper refuses to act on a manifest that does not pass `validateManifest`.

import { findFramework, type FrameworkId } from "./frameworks.ts";

export const MANIFEST_SCHEMA_VERSION = 1;

export const GENERATION_MODES = [
  "simple-wrapper",
  "enhanced-wrapper",
  "api-native",
  "hybrid",
  "full-application",
  "service-integration"
] as const;
export type GenerationMode = (typeof GENERATION_MODES)[number];

/** Modes the current generator can produce. The rest are designed but refused. */
export const IMPLEMENTED_MODES: readonly GenerationMode[] = ["simple-wrapper", "enhanced-wrapper", "api-native"];

export const OUTPUT_TARGETS = ["pwa", "tauri", "electron", "android", "ios"] as const;
export type OutputTarget = (typeof OUTPUT_TARGETS)[number];

export const PERMISSIONS = [
  "network:allowed-origins",
  "storage:app-local",
  "notifications",
  "downloads",
  "clipboard-write",
  "secrets:gateway"
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const EXPOSURES = ["loopback", "private", "external"] as const;
export type Exposure = (typeof EXPOSURES)[number];

export interface BrokerSecretReference {
  /** Security Agent vault secret id; metadata only, never the value. */
  secretId: string;
  /** Exact lease destination in canonical `scheme://host:port` form. */
  destination: string;
  /** Operation name granted by the lease, for example `wrapper-api-native-read`. */
  operation: string;
}

export interface SecretReference {
  /** Stable id used inside the app, e.g. "api". */
  id: string;
  /** `env:NAME` or `broker:lease_<id>` reference only. Never the value itself. */
  ref: string;
  purpose: string;
  /** HTTP header the gateway sets with the value (API Native). */
  header?: string;
  /** Prefix such as "Bearer " placed before the value. */
  scheme?: string;
  /** Required when `ref` names a Secret Broker lease. */
  broker?: BrokerSecretReference;
}

/** Environment variable name used when the generated child process receives this secret. */
export function secretEnvName(secret: SecretReference): string {
  if (secret.ref.startsWith("env:")) return secret.ref.slice(4);
  return `WRAPPER_SECRET_${secret.id.toUpperCase().replace(/-/g, "_")}`;
}

export interface ShortcutEntry {
  name: string;
  /** Path or absolute URL on an allowed origin. */
  url: string;
}

export interface ApiOperation {
  id: string;
  method: "GET";
  path: string;
  summary: string;
}

export interface ApplicationManifest {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  mode: GenerationMode;
  target: {
    url: string | null;
    apiBaseUrl: string | null;
    apiSpecUrl: string | null;
    operations: ApiOperation[];
  };
  platforms: OutputTarget[];
  frontend: { framework: FrameworkId };
  backend: { framework: FrameworkId | "none"; reason: string };
  database: { engine: FrameworkId | "none"; provider: "none" | "wrapper-local" | "base"; reason: string };
  permissions: Permission[];
  network: { allowedOrigins: string[]; exposure: Exposure };
  filesystem: { scope: "none" | "app-data" };
  ai: { provider: string; model: string; secretRef: string } | null;
  secrets: SecretReference[];
  ui: {
    themeColor: string;
    backgroundColor: string;
    window: { width: number; height: number };
    splash: boolean;
    navigation: boolean;
    externalLinks: "open-browser" | "block";
    downloads: "allow" | "block";
    shortcuts: ShortcutEntry[];
    icon: string | null;
  };
  build: { method: "static" | "export-only"; targets: OutputTarget[] };
  deploy: { method: "local"; host: "127.0.0.1" };
  license: { app: string; notices: string[] };
  dependencies: { name: string; version: string; license: string; source: string }[];
  security: { sandbox: "required"; webviewPrivilegedIpc: false; contentIsUntrusted: true };
}

export interface ValidationIssue {
  path: string;
  message: string;
}

const ID_PATTERN = /^[a-z][a-z0-9-]{2,39}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const ENV_SECRET_REF_PATTERN = /^env:[A-Z_][A-Z0-9_]{1,63}$/;
const BROKER_SECRET_REF_PATTERN = /^broker:lease_[a-z0-9]{16,64}$/;
const SECRET_REF_PATTERN = /^(?:env:[A-Z_][A-Z0-9_]{1,63}|broker:lease_[a-z0-9]{16,64})$/;
const HEADER_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const FORBIDDEN_HEADERS = new Set(["host", "cookie", "origin", "referer", "content-length", "transfer-encoding", "connection"]);

// Strings that look like credential values. A manifest only carries references.
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/
];

export function looksLikeSecretValue(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function collectStrings(value: unknown, path: string, out: { path: string; value: string }[]): void {
  if (typeof value === "string") out.push({ path, value });
  else if (Array.isArray(value)) value.forEach((item, index) => collectStrings(item, `${path}[${index}]`, out));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) collectStrings(item, path ? `${path}.${key}` : key, out);
  }
}

export function parseOrigin(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

/** Normalize a bare origin to the exact destination spelling used by Security Agent leases. */
export function canonicalBrokerDestination(value: string): string | null {
  const url = parseOrigin(value);
  if (!url) return null;
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) return null;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${url.hostname}:${port}`;
}

export function validateManifest(manifest: ApplicationManifest): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  const m = manifest as Partial<ApplicationManifest> & Record<string, unknown>;

  if (m.schemaVersion !== MANIFEST_SCHEMA_VERSION) add("schemaVersion", `must be ${MANIFEST_SCHEMA_VERSION}`);
  if (typeof m.id !== "string" || !ID_PATTERN.test(m.id)) add("id", "3-40 chars: lowercase letters, digits, hyphen; starts with a letter");
  if (typeof m.name !== "string" || !m.name.trim() || m.name.length > 80) add("name", "1-80 characters required");
  if (typeof m.version !== "string" || !VERSION_PATTERN.test(m.version)) add("version", "must be MAJOR.MINOR.PATCH");
  if (!GENERATION_MODES.includes(m.mode as GenerationMode)) add("mode", "unknown generation mode");

  const target = m.target;
  if (!target || typeof target !== "object") add("target", "required");
  else {
    for (const key of ["url", "apiBaseUrl", "apiSpecUrl"] as const) {
      const value = target[key];
      if (value !== null && (typeof value !== "string" || !parseOrigin(value))) add(`target.${key}`, "must be an http(s) URL without credentials, or null");
    }
    if (!Array.isArray(target.operations)) add("target.operations", "must be an array");
    else target.operations.forEach((op, index) => {
      if (op.method !== "GET") add(`target.operations[${index}].method`, "only GET operations are generated");
      if (typeof op.path !== "string" || !op.path.startsWith("/") || op.path.includes("..")) add(`target.operations[${index}].path`, "must be an absolute path without '..'");
      if (typeof op.id !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(op.id)) add(`target.operations[${index}].id`, "must be an identifier");
    });
    if ((m.mode === "simple-wrapper" || m.mode === "enhanced-wrapper") && !target.url) add("target.url", "required for wrapper modes");
    if (m.mode === "api-native" && !target.apiBaseUrl) add("target.apiBaseUrl", "required for API Native");
  }

  if (!Array.isArray(m.platforms) || m.platforms.length === 0) add("platforms", "at least one target platform");
  else m.platforms.forEach((p, i) => { if (!OUTPUT_TARGETS.includes(p)) add(`platforms[${i}]`, "unknown platform"); });

  if (!m.frontend || !findFramework(m.frontend.framework) || findFramework(m.frontend.framework)?.category !== "frontend") add("frontend.framework", "must be an allowlisted frontend framework");
  if (!m.backend) add("backend", "required");
  else if (m.backend.framework !== "none" && findFramework(m.backend.framework)?.category !== "backend") add("backend.framework", "must be an allowlisted backend framework or none");
  if (!m.database) add("database", "required");
  else {
    if (m.database.engine !== "none" && findFramework(m.database.engine)?.category !== "database") add("database.engine", "must be an allowlisted database engine or none");
    if ((m.database.engine === "none") !== (m.database.provider === "none")) add("database.provider", "engine and provider must both be none or both be set");
  }

  if (!Array.isArray(m.permissions)) add("permissions", "must be an array");
  else m.permissions.forEach((p, i) => { if (!PERMISSIONS.includes(p)) add(`permissions[${i}]`, "unknown permission"); });

  const network = m.network;
  if (!network) add("network", "required");
  else {
    if (!EXPOSURES.includes(network.exposure)) add("network.exposure", "unknown exposure");
    else if (network.exposure !== "loopback") add("network.exposure", "only loopback deployment is available; private and external deployment need Security Agent approval, which is not implemented");
    if (!Array.isArray(network.allowedOrigins)) add("network.allowedOrigins", "must be an array");
    else network.allowedOrigins.forEach((origin, i) => {
      const url = parseOrigin(origin);
      if (!url || url.origin !== origin) add(`network.allowedOrigins[${i}]`, "must be a bare origin such as https://example.com");
      else if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) add(`network.allowedOrigins[${i}]`, "plain http is only allowed for loopback services");
    });
    if (Array.isArray(network.allowedOrigins) && network.allowedOrigins.length > 0 && Array.isArray(m.permissions) && !m.permissions.includes("network:allowed-origins")) {
      add("permissions", "network:allowed-origins is required when allowedOrigins is not empty");
    }
    const origins = new Set(network.allowedOrigins ?? []);
    for (const key of ["url", "apiBaseUrl"] as const) {
      const value = target?.[key];
      const url = typeof value === "string" ? parseOrigin(value) : null;
      if (url && !origins.has(url.origin)) add(`target.${key}`, "origin must be listed in network.allowedOrigins");
    }
  }

  if (!m.filesystem || (m.filesystem.scope !== "none" && m.filesystem.scope !== "app-data")) add("filesystem.scope", "must be none or app-data");
  if (m.database && m.database.engine !== "none" && m.filesystem?.scope !== "app-data") add("filesystem.scope", "a database needs the app-data scope");
  if (m.database && m.database.engine !== "none" && Array.isArray(m.permissions) && !m.permissions.includes("storage:app-local")) add("permissions", "storage:app-local is required for an app database");

  if (m.ai !== null && m.ai !== undefined) {
    if (typeof m.ai.secretRef !== "string" || !ENV_SECRET_REF_PATTERN.test(m.ai.secretRef)) add("ai.secretRef", "must be an environment reference such as env:OPENAI_API_KEY");
  }
  if (!Array.isArray(m.secrets)) add("secrets", "must be an array");
  else {
    const ids = new Set<string>();
    m.secrets.forEach((secret, i) => {
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(secret.id) || ids.has(secret.id)) add(`secrets[${i}].id`, "unique lowercase id required");
      ids.add(secret.id);
      if (!SECRET_REF_PATTERN.test(secret.ref)) add(`secrets[${i}].ref`, "must be a reference such as env:SERVICE_TOKEN or broker:lease_<id>, never the value");
      if (secret.header !== undefined && (!HEADER_PATTERN.test(secret.header) || FORBIDDEN_HEADERS.has(secret.header.toLowerCase()))) add(`secrets[${i}].header`, "invalid or forbidden header name");
      if (BROKER_SECRET_REF_PATTERN.test(secret.ref)) {
        const broker = secret.broker;
        if (!broker || typeof broker !== "object") add(`secrets[${i}].broker`, "broker metadata is required for a broker lease reference");
        else {
          if (typeof broker.secretId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(broker.secretId)) add(`secrets[${i}].broker.secretId`, "must be a vault secret id");
          if (typeof broker.destination !== "string" || canonicalBrokerDestination(broker.destination) !== broker.destination) add(`secrets[${i}].broker.destination`, "must be a canonical bare origin such as https://api.example.com:443 (plain http only on loopback)");
          if (typeof broker.operation !== "string" || !/^[a-z][a-z0-9-]{2,63}$/.test(broker.operation)) add(`secrets[${i}].broker.operation`, "must be a lowercase kebab-case operation granted by the lease");
        }
      } else if (secret.broker !== undefined) {
        add(`secrets[${i}].broker`, "broker metadata is only valid with a broker lease reference");
      }
    });
    const apiBase = typeof target?.apiBaseUrl === "string" ? canonicalBrokerDestination(target.apiBaseUrl) : null;
    m.secrets.forEach((secret, i) => {
      if (BROKER_SECRET_REF_PATTERN.test(secret.ref) && apiBase && secret.broker && canonicalBrokerDestination(secret.broker.destination) !== apiBase) {
        add(`secrets[${i}].broker.destination`, "must be the canonical origin of target.apiBaseUrl");
      }
    });
    if (m.secrets.length > 0 && Array.isArray(m.permissions) && !m.permissions.includes("secrets:gateway")) add("permissions", "secrets:gateway is required when secrets are referenced");
  }

  const ui = m.ui;
  if (!ui) add("ui", "required");
  else {
    if (!COLOR_PATTERN.test(ui.themeColor)) add("ui.themeColor", "must be #rrggbb");
    if (!COLOR_PATTERN.test(ui.backgroundColor)) add("ui.backgroundColor", "must be #rrggbb");
    if (!ui.window || !Number.isInteger(ui.window.width) || !Number.isInteger(ui.window.height) || ui.window.width < 320 || ui.window.width > 7680 || ui.window.height < 320 || ui.window.height > 4320) add("ui.window", "width/height must be integers in 320-7680 / 320-4320");
    if (ui.externalLinks !== "open-browser" && ui.externalLinks !== "block") add("ui.externalLinks", "must be open-browser or block");
    if (ui.downloads !== "allow" && ui.downloads !== "block") add("ui.downloads", "must be allow or block");
    if (ui.downloads === "allow" && Array.isArray(m.permissions) && !m.permissions.includes("downloads")) add("permissions", "downloads permission is required when downloads are allowed");
    if (!Array.isArray(ui.shortcuts) || ui.shortcuts.length > 12) add("ui.shortcuts", "up to 12 shortcuts");
    else ui.shortcuts.forEach((s, i) => {
      if (typeof s.name !== "string" || !s.name.trim() || s.name.length > 40) add(`ui.shortcuts[${i}].name`, "1-40 characters");
      const isPath = typeof s.url === "string" && s.url.startsWith("/") && !s.url.startsWith("//");
      const url = typeof s.url === "string" && !isPath ? parseOrigin(s.url) : null;
      if (!isPath && (!url || !(network?.allowedOrigins ?? []).includes(url.origin))) add(`ui.shortcuts[${i}].url`, "must be a path or a URL on an allowed origin");
    });
    if (ui.icon !== null && (typeof ui.icon !== "string" || !/^data:image\/(png|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(ui.icon) || ui.icon.length > 200_000)) add("ui.icon", "must be a PNG/SVG data URL under 200 KB, or null");
  }

  if (!m.build || (m.build.method !== "static" && m.build.method !== "export-only")) add("build.method", "must be static or export-only");
  if (!m.deploy || m.deploy.method !== "local" || m.deploy.host !== "127.0.0.1") add("deploy", "only local deployment on 127.0.0.1 is allowed");
  if (!m.security || m.security.sandbox !== "required" || m.security.webviewPrivilegedIpc !== false || m.security.contentIsUntrusted !== true) {
    add("security", "sandbox must be required, WebView privileged IPC disabled and remote content untrusted");
  }
  if (!m.license || typeof m.license.app !== "string") add("license.app", "required");
  if (!Array.isArray(m.dependencies)) add("dependencies", "must be an array");

  const strings: { path: string; value: string }[] = [];
  collectStrings(m, "", strings);
  for (const entry of strings) {
    if (entry.path === "ui.icon") continue;
    if (looksLikeSecretValue(entry.value)) add(entry.path, "looks like a credential value; store it in the Secret Broker and reference it");
  }
  return issues;
}

export interface PermissionChange {
  kind: "permission" | "origin" | "secret" | "exposure" | "filesystem" | "database";
  value: string;
}

/** Grants in `next` that `approved` did not have. Each needs a fresh approval. */
export function permissionEscalations(approved: ApplicationManifest | null, next: ApplicationManifest): PermissionChange[] {
  const changes: PermissionChange[] = [];
  const before = approved;
  const has = <T>(list: readonly T[] | undefined, item: T) => (list ?? []).includes(item);
  for (const p of next.permissions) if (!before || !has(before.permissions, p)) changes.push({ kind: "permission", value: p });
  for (const o of next.network.allowedOrigins) if (!before || !has(before.network.allowedOrigins, o)) changes.push({ kind: "origin", value: o });
  const sameSecret = (a: SecretReference, b: SecretReference) =>
    a.ref === b.ref && a.header === b.header && a.scheme === b.scheme && a.purpose === b.purpose &&
    a.broker?.secretId === b.broker?.secretId && a.broker?.destination === b.broker?.destination && a.broker?.operation === b.broker?.operation;
  for (const s of next.secrets) if (!before || !before.secrets.some((b) => sameSecret(b, s))) changes.push({ kind: "secret", value: s.ref });
  if (!before || before.network.exposure !== next.network.exposure) changes.push({ kind: "exposure", value: next.network.exposure });
  if (!before || before.filesystem.scope !== next.filesystem.scope) if (next.filesystem.scope !== "none") changes.push({ kind: "filesystem", value: next.filesystem.scope });
  if (!before || before.database.engine !== next.database.engine) if (next.database.engine !== "none") changes.push({ kind: "database", value: next.database.engine });
  return changes;
}
