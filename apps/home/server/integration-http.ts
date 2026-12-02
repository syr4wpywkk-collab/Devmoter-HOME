import {
  apiMajorsCompatible,
  apiMajorFromPath,
  normalizeModuleError,
  type ContractIssue,
  type ModuleEndpointRef,
  type ModuleEndpointRefs,
  type ModuleIntegrationManifest
} from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { parseLoopbackUrl } from "./loopback.ts";
import { readCapped, type Fetcher } from "./module-status.ts";
import type { IntegrationEndpointProbeState, IntegrationEndpointReport, IntegrationProbeError } from "./integration-types.ts";

export type IntegrationEndpointKey = keyof ModuleEndpointRefs;

export interface EndpointPlan {
  ready: boolean;
  endpoint: ModuleEndpointRef | null;
  url: URL | null;
  headers: Record<string, string>;
  apiVersion: number | null;
  apiSurface: "current" | "deprecated" | "retired" | "unversioned" | null;
  error: IntegrationProbeError | null;
}

export function integrationError(code: string, message: string, options: Partial<IntegrationProbeError> = {}): IntegrationProbeError {
  const { retryable = false, ...rest } = options;
  return { code, message, retryable, ...rest };
}

export function integrationBaseUrlEnv(definition: ModuleDefinition): string {
  return definition.health?.urlEnv ?? `DEVMOTER_HOME_${definition.id.toUpperCase().replace(/-/g, "_")}_URL`;
}

function planError(endpoint: ModuleEndpointRef | null, apiVersion: number | null, apiSurface: EndpointPlan["apiSurface"], error: IntegrationProbeError): EndpointPlan {
  return { ready: false, endpoint, url: null, headers: {}, apiVersion, apiSurface, error };
}

/** Resolves a manifest endpoint to a loopback URL and explicitly supported authentication. */
export function planModuleEndpoint(
  definition: ModuleDefinition,
  manifest: ModuleIntegrationManifest | null,
  key: IntegrationEndpointKey,
  env: NodeJS.ProcessEnv,
  serviceToken: string | null
): EndpointPlan {
  const endpoint = manifest?.endpoints?.[key] ?? null;
  if (!endpoint) return { ready: false, endpoint: null, url: null, headers: {}, apiVersion: null, apiSurface: null, error: null };
  const pathMajor = apiMajorFromPath(endpoint.path);
  const apiVersion = endpoint.apiVersion ?? pathMajor;
  const surface = apiVersion === null ? null : (manifest?.api ?? []).find((item) => item.major === apiVersion)?.state ?? null;
  const apiSurface = apiVersion === null ? "unversioned" as const : surface;
  if (!endpoint.methods.includes("GET")) {
    return planError(endpoint, apiVersion, apiSurface, integrationError("method_not_allowed", "Endpoint does not allow read-only GET access"));
  }
  if ((apiVersion !== null && !apiMajorsCompatible(1, apiVersion)) || surface === "retired") {
    return planError(endpoint, apiVersion, apiSurface, integrationError("version_not_supported", "HOME supports only active integration API major v1"));
  }
  const configured = env[integrationBaseUrlEnv(definition)];
  if (!configured) return planError(endpoint, apiVersion, apiSurface, integrationError("endpoint_not_configured", "Module loopback URL is not configured", { retryable: true }));
  const base = parseLoopbackUrl(configured);
  if (!base) return planError(endpoint, apiVersion, apiSurface, integrationError("endpoint_rejected", "Configured module URL is not a credential-free loopback URL"));

  // Resolve and verify the endpoint before adding any service credential.
  let target: URL;
  try {
    target = new URL(endpoint.path, base.origin);
  } catch {
    return planError(endpoint, apiVersion, apiSurface, integrationError("endpoint_rejected", "Invalid module endpoint path"));
  }
  if (!endpoint.path.startsWith("/") || endpoint.path.startsWith("//") || target.origin !== base.origin ||
      target.username || target.password || target.hash) {
    return planError(endpoint, apiVersion, apiSurface, integrationError("endpoint_rejected", "Module endpoint must stay within its configured loopback authority"));
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (endpoint.auth.scheme === "service-token") {
    const authorization = endpoint.auth.authorization;
    const principal = authorization?.principal;
    const resource = authorization?.resource;
    if (!authorization || !principal || principal.kind !== "service" || principal.id !== "home" || authorization.action !== "read" ||
        !resource || resource.kind !== "module" || resource.id !== definition.id ||
        (resource.module !== undefined && resource.module !== definition.id)) {
      return planError(endpoint, apiVersion, apiSurface, integrationError("unsupported_authorization", "Endpoint does not declare read authorization for service:home on this module"));
    }
    if (!serviceToken) return planError(endpoint, apiVersion, apiSurface, integrationError("auth_unavailable", "DEVMOTER_HOME_SERVICE_TOKEN_FILE is not configured or readable", { retryable: true }));
    headers.authorization = `Bearer ${serviceToken}`;
  } else if (endpoint.auth.scheme !== "none") {
    return planError(endpoint, apiVersion, apiSurface, integrationError("unsupported_auth", `HOME does not implicitly use ${endpoint.auth.scheme} credentials`));
  }
  return { ready: true, endpoint, url: target, headers, apiVersion, apiSurface, error: null };
}

export function endpointStateForError(error: IntegrationProbeError): IntegrationEndpointProbeState {
  if (error.code === "unauthorized" || error.code === "forbidden") return "unauthorized";
  if (error.code.startsWith("invalid")) return "invalid";
  if (["unsupported_auth", "unsupported_authorization", "version_not_supported", "method_not_allowed"].includes(error.code)) return "unsupported";
  if (["endpoint_not_configured", "endpoint_rejected", "auth_unavailable", "connection_refused", "timeout", "unavailable", "dependency_unavailable"].includes(error.code)) return "unavailable";
  return "error";
}

export function plannedEndpointReport<T>(plan: EndpointPlan): IntegrationEndpointReport<T> {
  if (!plan.endpoint) {
    return { state: "not_declared", declared: false, path: null, apiVersion: null, apiSurface: null, auth: null };
  }
  const error = plan.error ?? integrationError("unavailable", "Endpoint is unavailable", { retryable: true });
  return {
    state: endpointStateForError(error),
    declared: true,
    path: plan.endpoint.path,
    apiVersion: plan.apiVersion,
    apiSurface: plan.apiSurface,
    auth: plan.endpoint.auth.scheme,
    error
  };
}

export function networkError(error: unknown): IntegrationProbeError {
  const cause = (error as { cause?: { code?: string } })?.cause;
  const code = cause?.code ?? (error as { code?: string })?.code;
  if (code === "ECONNREFUSED") return integrationError("connection_refused", "Module connection was refused", { retryable: true });
  if ((error as Error)?.name === "TimeoutError" || (error as Error)?.name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT") {
    return integrationError("timeout", "Module probe timed out", { retryable: true });
  }
  return integrationError("probe_failed", "Module probe failed", { retryable: true });
}

/** Converts a module error without echoing legacy free text into HOME's new API. */
export function upstreamModuleError(value: unknown, status: number): IntegrationProbeError | null {
  const normalized = normalizeModuleError(value);
  if (!normalized) return null;
  if (normalized.format === "legacy-string") {
    return integrationError("module_error", "Module returned a legacy error response", {
      status,
      retryable: status >= 500,
      details: { legacy: true, status }
    });
  }
  return integrationError(normalized.code, normalized.message ?? "Module returned an error", {
    status,
    retryable: normalized.retryable ?? status >= 500,
    ...(normalized.details ? { details: normalized.details } : {})
  });
}

export interface JsonFetchResult {
  value?: unknown;
  error?: IntegrationProbeError;
}

/** Bounded JSON GET: loopback URL from the plan, no redirects, byte cap and no upstream free text. */
export async function fetchJson(plan: EndpointPlan, fetcher: Fetcher, timeoutMs: number, maxBytes: number, acceptedStatuses: readonly number[] = []): Promise<JsonFetchResult> {
  if (!plan.ready || !plan.url) return { error: plan.error ?? integrationError("unavailable", "Endpoint is unavailable", { retryable: true }) };
  let response: Response;
  try {
    response = await fetcher(plan.url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual", headers: plan.headers });
  } catch (error) {
    return { error: networkError(error) };
  }
  let body: string | null;
  try {
    body = await readCapped(response, maxBytes);
  } catch {
    return { error: integrationError("probe_failed", "Module response could not be read", { retryable: true }) };
  }
  const ok = response.ok || acceptedStatuses.includes(response.status);
  if (!ok) {
    if (body !== null) {
      try {
        const fromModule = upstreamModuleError(JSON.parse(body), response.status);
        if (fromModule) return { error: fromModule };
      } catch {
        // Fall through to the fixed transport error.
      }
    }
    const code = response.status === 401 ? "unauthorized" : response.status === 403 ? "forbidden" : "bad_response";
    return { error: integrationError(code, response.status === 401 || response.status === 403 ? "Module refused the request" : "Module returned an unsuccessful response", { status: response.status, retryable: response.status >= 500 }) };
  }
  if (body === null) return { error: integrationError("payload_too_large", "Module response exceeded the configured byte cap", { status: response.status, retryable: true }) };
  try {
    return { value: JSON.parse(body) as unknown };
  } catch {
    return { error: integrationError("invalid_json", "Module response was not valid JSON", { status: response.status }) };
  }
}

export type PayloadValidator<T> = (value: unknown) => { ok: true; value: T; format?: "current" | "legacy" } | { ok: false; issues: ContractIssue[] };

export async function probeContractEndpoint<T>(
  plan: EndpointPlan,
  fetcher: Fetcher,
  timeoutMs: number,
  maxBytes: number,
  validate: PayloadValidator<T>,
  acceptedStatuses: readonly number[] = []
): Promise<IntegrationEndpointReport<T>> {
  if (!plan.ready || !plan.endpoint) return plannedEndpointReport<T>(plan);
  const base: Omit<IntegrationEndpointReport<T>, "state"> = {
    declared: true,
    path: plan.endpoint.path,
    apiVersion: plan.apiVersion,
    apiSurface: plan.apiSurface,
    auth: plan.endpoint.auth.scheme
  };
  const fetched = await fetchJson(plan, fetcher, timeoutMs, maxBytes, acceptedStatuses);
  if (fetched.error) return { ...base, state: endpointStateForError(fetched.error), error: fetched.error };
  const validated = validate(fetched.value);
  if (validated.ok) return { ...base, state: "available", format: validated.format ?? "current", report: validated.value };
  const asModuleError = upstreamModuleError(fetched.value, 200);
  if (asModuleError) return { ...base, state: endpointStateForError(asModuleError), error: asModuleError };
  const issues = validated.issues.slice(0, 5).map((item) => ({ code: item.code, path: item.path, message: item.message }));
  const error = integrationError("invalid_response", "Module response failed contract validation", { issues });
  return { ...base, state: "invalid", error };
}
