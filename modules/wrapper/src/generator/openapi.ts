import type { ApiOperation } from "../../../../packages/wrapper-contracts/src/index.ts";

export interface ParsedApi {
  title: string | null;
  baseUrl: string | null;
  operations: ApiOperation[];
  skipped: { method: string; path: string; reason: string }[];
}

const METHODS = ["get", "post", "put", "patch", "delete"];

/**
 * Extract read-only operations from an OpenAPI 3 / Swagger 2 document. Only GET
 * operations without required parameters are generated in the MVP; everything
 * else is listed as skipped so the user sees what was left out.
 */
export function parseOpenApi(doc: unknown, specUrl: string | null, baseOverride: string | null = null): ParsedApi {
  const result: ParsedApi = { title: null, baseUrl: null, operations: [], skipped: [] };
  if (!doc || typeof doc !== "object") return result;
  const d = doc as Record<string, any>;
  if (typeof d.info?.title === "string") result.title = d.info.title.slice(0, 80);
  const firstServer = (list: unknown): string | null | undefined => {
    if (!Array.isArray(list) || typeof list[0]?.url !== "string") return undefined;
    const vars = (list[0].variables ?? {}) as Record<string, { default?: unknown }>;
    const url = String(list[0].url).replace(/\{([^}]+)\}/g, (m: string, name: string) => (typeof vars[name]?.default === "string" ? String(vars[name].default) : m));
    if (url.includes("{")) return null;
    try { return new URL(url, specUrl ?? undefined).toString(); } catch { return null; }
  };
  // Path- or operation-level servers override the document's; without document servers the first one becomes the base.
  const effectiveServer = (item: any, op: any) => firstServer(op?.servers) ?? firstServer(item?.servers);
  const topServer = firstServer(d.servers);
  const firstLocal = Object.values((d.paths ?? {}) as Record<string, any>).filter((item) => item?.get).map((item) => effectiveServer(item, item.get)).find((s) => typeof s === "string");
  if (baseOverride) {
    result.baseUrl = baseOverride;
  } else if (topServer !== undefined) {
    result.baseUrl = topServer;
  } else if (typeof d.openapi === "string" && firstLocal) {
    result.baseUrl = firstLocal;
  } else if (typeof d.openapi === "string" && specUrl) {
    result.baseUrl = new URL("/", specUrl).toString();
  } else if (typeof d.host === "string") {
    const scheme = Array.isArray(d.schemes) && d.schemes.includes("https") ? "https" : (d.schemes?.[0] ?? "https");
    result.baseUrl = `${scheme}://${d.host}${typeof d.basePath === "string" ? d.basePath : ""}`;
  }
  const ids = new Set<string>();
  for (const [p, item] of Object.entries((d.paths ?? {}) as Record<string, any>)) {
    if (!p.startsWith("/") || !item || typeof item !== "object") continue;
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      if (method !== "get") { result.skipped.push({ method: method.toUpperCase(), path: p, reason: "書き込み操作は MVP では生成しない" }); continue; }
      const server = effectiveServer(item, op);
      const norm = (u: string | null | undefined) => (u ?? "").replace(/\/+$/, "");
      if (server !== undefined && norm(server) !== norm(result.baseUrl)) { result.skipped.push({ method: "GET", path: p, reason: "ベース URL と異なるサーバーの操作" }); continue; }
      const params = [...(Array.isArray(item.parameters) ? item.parameters : []), ...(Array.isArray(op.parameters) ? op.parameters : [])].map((x: any) => resolveRef(d, x));
      if (p.includes("{") || params.some((x: any) => x === null || x?.required === true)) { result.skipped.push({ method: "GET", path: p, reason: "必須パラメーターがある" }); continue; }
      if (result.operations.length >= 30) { result.skipped.push({ method: "GET", path: p, reason: "30 操作の上限" }); continue; }
      let id = (typeof op.operationId === "string" ? op.operationId : `get${p}`).replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
      if (!/^[A-Za-z]/.test(id)) id = `op_${id}`;
      while (ids.has(id)) id += "_2";
      ids.add(id);
      const summary = typeof op.summary === "string" ? op.summary : typeof op.description === "string" ? op.description : p;
      result.operations.push({ id, method: "GET", path: p, summary: summary.replace(/[\u0000-\u001f]/g, " ").slice(0, 80) });
    }
  }
  return result;
}

/** Resolve a local `$ref` (`#/components/parameters/X`, `#/parameters/X`); unresolvable refs return null and are treated as required. */
function resolveRef(doc: Record<string, any>, value: any, depth = 0): any {
  if (!value || typeof value !== "object" || typeof value.$ref !== "string") return value;
  if (!value.$ref.startsWith("#/") || depth >= 8) return null;
  let node: any = doc;
  try {
    for (const raw of value.$ref.slice(2).split("/")) {
      const part = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
      node = node && typeof node === "object" ? node[part] : undefined;
    }
  } catch {
    return null;
  }
  return node && typeof node === "object" ? resolveRef(doc, node, depth + 1) : null;
}
