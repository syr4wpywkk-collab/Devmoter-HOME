declare global {
  interface Window {
    __DECIDE_TOKEN__?: string;
  }
}

export class ApiError extends Error {
  status: number;
  kind?: string;
  constructor(status: number, message: string, kind?: string) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (window.__DECIDE_TOKEN__) headers["x-decide-token"] = window.__DECIDE_TOKEN__;
  let res: Response;
  try {
    res = await fetch(`/api/decide${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, "Decide サービスに接続できません（手動分析はそのまま使えます）");
  }
  const json = await res.json().catch(() => ({}));
  if (res.status === 401) throw new ApiError(401, "Decide サービスの認証がありません。起動時に表示された ?token= 付きの URL で開いてください（手動分析はそのまま使えます）");
  if (!res.ok) throw new ApiError(res.status, json.error ?? `HTTP ${res.status}`, json.kind);
  return json as T;
}

export type ProviderInfo = { id: string; label: string; external: boolean; configured: boolean; models: { id: string; free: boolean; description?: string }[] };
export type Usage = { month: string; monthlyBudgetUsd: number; monthSpentUsd: number; remainingUsd: number; monthRequests: number; dayRequests: number; inputTokens: number; outputTokens: number; cacheHits: number; failureRate: number; avgLatencyMs: number; costIncludesEstimates: boolean };
export type Settings = { externalEnabled: boolean; allowPaidModels: boolean; monthlyUsd: number; dailyRequestLimit: number; requestsPerMinute: number; maxRetries: number };
export type Status = { providers: ProviderInfo[]; settings: Settings; usage: Usage; exportFormats: string[] };

export const api = {
  status: () => call<Status>("GET", "/status"),
  settings: (patch: Partial<Settings>) => call<Settings>("PUT", "/settings", patch),
  evaluate: (body: unknown) => call<any>("POST", "/evaluate", body),
  agent: (body: unknown) => call<any>("POST", "/agent", body),
  history: () => call<{ id: string; title: string; mode: string; updatedAt: string; finalDecision?: { optionId: string } }[]>("GET", "/history"),
  load: (id: string) => call<any>("GET", `/history/${id}`),
  create: (rec: unknown) => call<any>("POST", "/history", rec),
  save: (id: string, rec: unknown) => call<any>("PUT", `/history/${id}`, rec),
  exportUrl: async (id: string, format: string) => {
    const headers: Record<string, string> = {};
    if (window.__DECIDE_TOKEN__) headers["x-decide-token"] = window.__DECIDE_TOKEN__;
    const res = await fetch(`/api/decide/history/${id}/export?format=${format}`, { headers });
    if (!res.ok) throw new ApiError(res.status, "export failed");
    return URL.createObjectURL(await res.blob());
  },
};
