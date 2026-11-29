import { assertAllowedEndpoint } from "../network.ts";
import { parseResponse, validateRequest } from "../schema.ts";
import { ProviderError } from "./types.ts";
import type { DecisionProvider, DecisionRequest, DecisionResponse, ModelInfo } from "./types.ts";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export type SystemOneConfig = {
  id: string;
  label: string;
  endpoint: string;
  models: ModelInfo[];
  apiKey: () => string | undefined;
  allowedHosts?: string[];
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
  fetch?: FetchLike;
};

/** Official endpoints and model IDs (docs.typesafe.ai, opencode.ai/docs/console, openrouter.ai). Verify before relying on them. */
export const PROVIDER_PRESETS = {
  typesafe: {
    label: "TypeSafe Direct API",
    endpoint: "https://api.typesafe.ai/v1/systemone",
    env: "TYPESAFE_API_KEY",
    models: [
      { id: "jev-latest", free: false, description: "alias of the newest stable Jev" },
      { id: "jev-1.14.0", free: false },
      { id: "jev-1.13.0", free: false },
    ],
  },
  opencode: {
    label: "OpenCode Console",
    endpoint: "https://opencode.ai/inference/systemone/v1/systemone",
    env: "OPENCODE_API_KEY",
    models: [
      { id: "jev-1.13-free", free: true, description: "limited-time free tier" },
      { id: "jev-1.14", free: false },
      { id: "jev-1.13", free: false },
    ],
  },
  openrouter: {
    label: "OpenRouter Decisions API",
    endpoint: "https://openrouter.ai/api/alpha/decisions",
    env: "OPENROUTER_API_KEY",
    models: [{ id: "typesafe/jev-1.13", free: false }],
  },
} as const;

export type PresetId = keyof typeof PROVIDER_PRESETS;

function classify(status: number, retryAfter: string | null, body: string): ProviderError {
  const detail = body.slice(0, 200).replace(/\s+/g, " ");
  const retryAfterMs = retryAfter && Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : undefined;
  if (status === 401 || status === 403) return new ProviderError("auth", "provider rejected the API key", { status });
  if (status === 429) return new ProviderError("rate_limit", "provider rate limit reached", { status, retryAfterMs });
  if (status === 400 || status === 413 || status === 422) return new ProviderError("invalid_request", `provider rejected the request: ${detail}`, { status });
  if (status === 402) return new ProviderError("budget", "provider reports insufficient credit", { status });
  return new ProviderError("server", `provider error ${status}`, { status });
}

export class SystemOneProvider implements DecisionProvider {
  readonly id: string;
  readonly label: string;
  readonly external = true;
  private config: SystemOneConfig;
  private endpoint: URL;

  constructor(config: SystemOneConfig) {
    this.config = config;
    this.id = config.id;
    this.label = config.label;
    this.endpoint = assertAllowedEndpoint(config.endpoint, config.allowedHosts);
  }

  models(): ModelInfo[] {
    return this.config.models;
  }

  hasKey(): boolean {
    return Boolean(this.config.apiKey());
  }

  async evaluate(request: DecisionRequest, signal?: AbortSignal): Promise<DecisionResponse> {
    validateRequest(request);
    const key = this.config.apiKey();
    if (!key) throw new ProviderError("auth", `${this.label} API key is not configured`);
    const doFetch = this.config.fetch ?? (globalThis.fetch as unknown as FetchLike);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), this.config.timeoutMs ?? 30_000);
    const timeout = controller.signal;
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await doFetch(this.endpoint.toString(), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...(this.config.extraHeaders ?? {}) },
        body: JSON.stringify(request),
        signal: combined,
      });
    } catch (err) {
      if ((err as Error)?.name === "TimeoutError" || timeout.aborted) throw new ProviderError("timeout", `${this.label} timed out`);
      throw new ProviderError("network", `${this.label} is unreachable`);
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) throw classify(res.status, res.headers.get("retry-after"), text);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ProviderError("invalid_response", "provider returned non-JSON");
    }
    return parseResponse(request, json);
  }
}

export function presetProvider(id: PresetId, opts: { apiKey?: () => string | undefined; fetch?: FetchLike; timeoutMs?: number; endpoint?: string; allowedHosts?: string[] } = {}) {
  const p = PROVIDER_PRESETS[id];
  return new SystemOneProvider({
    id,
    label: p.label,
    endpoint: opts.endpoint ?? p.endpoint,
    models: p.models.map((m) => ({ ...m })),
    apiKey: opts.apiKey ?? (() => process.env[p.env]),
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs,
    allowedHosts: opts.allowedHosts,
    extraHeaders: id === "openrouter" ? { "x-title": "DevMoter Decide" } : undefined,
  });
}
