import { GENERATION_MODES, OUTPUT_TARGETS, canonicalBrokerDestination, parseOrigin, type GenerationMode, type OutputTarget } from "../../../packages/wrapper-contracts/src/index.ts";

export interface CreateAppInput {
  name: string;
  url: string | null;
  apiSpecUrl: string | null;
  apiBaseUrl: string | null;
  requirements: string;
  platforms: OutputTarget[];
  mode: GenerationMode | "auto";
  database: "auto" | "none" | "sqlite" | "postgresql" | "duckdb" | "valkey";
  allowedOrigins: string[];
  allowPrivateNetwork: boolean;
  enhancements: string[];
  templateId: string | null;
  model: { provider: string; model: string; secretRef: string } | null;
  apiSecret: { ref: string; header: string; scheme: string; secretId?: string; destination?: string; operation?: string } | null;
  ui: { themeColor?: string; width?: number; height?: number; splash?: boolean; externalLinks?: "open-browser" | "block"; downloads?: "allow" | "block" };
}

export class InputError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(issues.join("; "));
    this.issues = issues;
  }
}

const ENHANCEMENTS = ["bookmarks", "shortcuts", "keyboard"];

function optionalUrl(value: unknown, field: string, issues: string[]): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 2048) { issues.push(`${field}: URL を入力してください`); return null; }
  const url = parseOrigin(value.trim());
  if (!url) { issues.push(`${field}: http(s) の URL で、ユーザー名やパスワードを含まないものを入力してください`); return null; }
  url.hash = "";
  return url.toString();
}

/** Validate the Create App form. Unknown fields are ignored; nothing is trusted as-is. */
export function parseCreateAppInput(body: unknown): CreateAppInput {
  const issues: string[] = [];
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const name = typeof b.name === "string" ? b.name.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  if (!name || name.length > 80) issues.push("name: 1〜80 文字のアプリ名を入力してください");
  const url = optionalUrl(b.url, "url", issues);
  const apiSpecUrl = optionalUrl(b.apiSpecUrl, "apiSpecUrl", issues);
  const apiBaseUrl = optionalUrl(b.apiBaseUrl, "apiBaseUrl", issues);
  const requirements = typeof b.requirements === "string" ? b.requirements.slice(0, 4000) : "";
  if (!url && !apiSpecUrl && !apiBaseUrl && !requirements.trim()) issues.push("url: URL・API 仕様・要件のいずれかを入力してください");
  const platforms = Array.isArray(b.platforms) ? [...new Set(b.platforms)] : ["pwa"];
  for (const p of platforms) if (!OUTPUT_TARGETS.includes(p as OutputTarget)) issues.push(`platforms: 未対応のプラットフォーム ${String(p)}`);
  const mode = (b.mode ?? "auto") as GenerationMode | "auto";
  if (mode !== "auto" && !GENERATION_MODES.includes(mode)) issues.push("mode: 未知の生成モード");
  const database = (b.database ?? "auto") as CreateAppInput["database"];
  if (!["auto", "none", "sqlite", "postgresql", "duckdb", "valkey"].includes(database)) issues.push("database: auto / none / sqlite / postgresql / duckdb / valkey のいずれか");
  const allowedOrigins: string[] = [];
  for (const raw of Array.isArray(b.allowedOrigins) ? b.allowedOrigins : []) {
    const u = typeof raw === "string" ? parseOrigin(raw.trim()) : null;
    if (!u) issues.push(`allowedOrigins: ${String(raw).slice(0, 60)} はオリジンではありません`);
    else allowedOrigins.push(u.origin);
  }
  const enhancements = (Array.isArray(b.enhancements) ? b.enhancements : []).filter((e): e is string => typeof e === "string" && ENHANCEMENTS.includes(e));
  let model: CreateAppInput["model"] = null;
  if (b.model && typeof b.model === "object") {
    const m = b.model as Record<string, unknown>;
    if (typeof m.provider === "string" && typeof m.model === "string" && typeof m.secretRef === "string") model = { provider: m.provider.slice(0, 40), model: m.model.slice(0, 80), secretRef: m.secretRef };
  }
  let apiSecret: CreateAppInput["apiSecret"] = null;
  if (b.apiSecret && typeof b.apiSecret === "object") {
    const s = b.apiSecret as Record<string, unknown>;
    if (typeof s.ref === "string" && s.ref && s.ref.length <= 120) {
      apiSecret = { ref: s.ref, header: typeof s.header === "string" && s.header ? s.header : "Authorization", scheme: typeof s.scheme === "string" ? s.scheme.slice(0, 20) : "Bearer " };
      if (s.ref.startsWith("broker:")) {
        const secretId = typeof s.secretId === "string" ? s.secretId : "";
        const destination = typeof s.destination === "string" ? canonicalBrokerDestination(s.destination) : null;
        const operation = typeof s.operation === "string" ? s.operation : "";
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(secretId)) issues.push("apiSecret.secretId: Security Agent の vault secret id を入力してください");
        if (!destination) issues.push("apiSecret.destination: https のオリジン（loopback のみ http）を入力してください");
        if (!/^[a-z][a-z0-9-]{2,63}$/.test(operation)) issues.push("apiSecret.operation: lease に許可した小文字 kebab-case の操作名を入力してください");
        if (secretId && destination && operation) Object.assign(apiSecret, { secretId, destination, operation });
      }
    }
  }
  const uiRaw = (b.ui && typeof b.ui === "object" ? b.ui : {}) as Record<string, unknown>;
  const ui: CreateAppInput["ui"] = {};
  if (typeof uiRaw.themeColor === "string") ui.themeColor = uiRaw.themeColor;
  if (typeof uiRaw.width === "number") ui.width = uiRaw.width;
  if (typeof uiRaw.height === "number") ui.height = uiRaw.height;
  if (typeof uiRaw.splash === "boolean") ui.splash = uiRaw.splash;
  if (uiRaw.externalLinks === "open-browser" || uiRaw.externalLinks === "block") ui.externalLinks = uiRaw.externalLinks;
  if (uiRaw.downloads === "allow" || uiRaw.downloads === "block") ui.downloads = uiRaw.downloads;
  if (issues.length) throw new InputError(issues);
  return {
    name, url, apiSpecUrl, apiBaseUrl, requirements, platforms: platforms as OutputTarget[], mode, database, allowedOrigins,
    allowPrivateNetwork: b.allowPrivateNetwork === true, enhancements, templateId: typeof b.templateId === "string" ? b.templateId : null, model, apiSecret, ui
  };
}
