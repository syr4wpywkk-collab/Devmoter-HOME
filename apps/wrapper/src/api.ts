let csrf = "";

export function isHomeMounted(): boolean { return location.pathname.startsWith("/apps/wrapper/"); }
function apiPath(path: string): string {
  return isHomeMounted() ? "/api/home/v1/workspaces/wrapper" + path.slice("/api".length) : path;
}

export class ApiError extends Error {
  readonly status: number;
  readonly issues: string[];
  constructor(status: number, message: string, issues: string[] = []) {
    super(message);
    this.status = status;
    this.issues = issues;
  }
}

export async function bootstrap<T>(): Promise<T> {
  const data = await request<T & { csrfToken: string }>("GET", "/api/bootstrap");
  csrf = isHomeMounted() ? "" : data.csrfToken;
  return data;
}

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== "GET") {
    if (isHomeMounted()) {
      if (method !== "POST" || path !== "/api/architecture") throw new ApiError(403, "この操作はホスト上のWrapperで行ってください。");
      headers["x-devmoter-wrapper-preview"] = "1";
    } else headers["x-csrf-token"] = csrf;
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(apiPath(path), { method, headers, credentials: "same-origin", cache: "no-store", body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? `HTTP ${res.status}`, (data as { issues?: string[] }).issues ?? []);
  return data as T;
}

export const get = <T,>(path: string) => request<T>("GET", path);
export const post = <T,>(path: string, body: unknown = {}) => request<T>("POST", path, body);

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export function time(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
