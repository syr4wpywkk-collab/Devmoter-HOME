import {
  MODULE_EVENT_TYPES,
  moduleEventSource,
  validateCoreModuleEvent,
  validateModuleEvent,
  type ModuleEvent,
  type JsonValue
} from "@devmoter/contracts";
import { randomUUID } from "node:crypto";
import { TtlCache } from "./cache.ts";
import { endpointStateForError, integrationError, networkError, planModuleEndpoint, upstreamModuleError, type EndpointPlan } from "./integration-http.ts";
import type { HomeIntegrationEventsResponse, HomeModuleIntegrationSnapshot, IntegrationEventSourceReport, IntegrationProbeError } from "./integration-types.ts";
import type { LoadedModule } from "./module-integration.ts";
import { readCapped, type Fetcher } from "./module-status.ts";
import { readHomeServiceToken } from "./service-token.ts";

const MAX_EVENT_BYTES = 256 * 1024;
const MAX_EVENTS_PER_MODULE = 100;
const MAX_EVENTS_TOTAL = 200;

function jsonDepth(value: unknown, depth = 1): number {
  if (value === null || typeof value !== "object" || depth > 13) return depth;
  let deepest = depth;
  for (const entry of Object.values(value)) {
    if (entry && typeof entry === "object") deepest = Math.max(deepest, jsonDepth(entry, depth + 1));
    if (deepest > 13) break;
  }
  return deepest;
}

function encodedDataSize(value: unknown): number | null {
  try {
    return value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return null;
  }
}

function validEvent(value: unknown, expectedModule: string): ModuleEvent | null {
  if (!value || typeof value !== "object") return null;
  if (jsonDepth(value) > 13) return null;
  const event = value as ModuleEvent;
  // Only retain fields in the DevMoter event profile, never arbitrary envelope extensions.
  const allowed = new Set(["specversion", "id", "source", "type", "time", "subject", "datacontenttype", "data"]);
  if (Object.keys(value).some(key => !allowed.has(key))) return null;
  if (event.source !== moduleEventSource(expectedModule) && !event.source?.startsWith(`${moduleEventSource(expectedModule)}/`)) return null;
  const core = MODULE_EVENT_TYPES.includes(event.type as (typeof MODULE_EVENT_TYPES)[number]);
  if ((core ? validateCoreModuleEvent(value) : validateModuleEvent(value)).length !== 0) return null;
  // Defense-in-depth while the shared validator is reviewed: enforce the contract's encoded-size and depth ceilings in bytes, not UTF-16 units.
  const dataBytes = encodedDataSize(event.data);
  if (jsonDepth(event.data) > 12 || dataBytes === null || dataBytes > 64 * 1024) return null;
  return event;
}

export function parseNdjsonEvents(text: string, expectedModule: string, maxEvents = MAX_EVENTS_PER_MODULE): { events: ModuleEvent[]; invalid: number; truncated: boolean } {
  const events: ModuleEvent[] = [];
  let invalid = 0;
  let truncated = false;
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && !text.endsWith("\n")) lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    if (events.length >= maxEvents) {
      truncated = true;
      break;
    }
    try {
      const event = validEvent(JSON.parse(line), expectedModule);
      if (event) events.push(event);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  return { events, invalid, truncated };
}

export function parseSseEvents(text: string, expectedModule: string, maxEvents = MAX_EVENTS_PER_MODULE): { events: ModuleEvent[]; invalid: number; truncated: boolean } {
  const events: ModuleEvent[] = [];
  let invalid = 0;
  let truncated = false;
  for (const frame of text.replace(/\r\n/g, "\n").split("\n\n")) {
    if (!frame.trim()) continue;
    if (events.length >= maxEvents) {
      truncated = true;
      break;
    }
    const data: string[] = [];
    for (const line of frame.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const index = line.indexOf(":");
      const field = index === -1 ? line : line.slice(0, index);
      let value = index === -1 ? "" : line.slice(index + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") data.push(value);
    }
    if (data.length === 0) continue;
    try {
      const event = validEvent(JSON.parse(data.join("\n")), expectedModule);
      if (event) events.push(event);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  return { events, invalid, truncated };
}

/** De-duplicating bounded ring of validated CloudEvents. */
export class IntegrationEventLog {
  #events: ModuleEvent[] = [];
  #keys = new Set<string>();
  readonly #limit: number;

  constructor(limit = MAX_EVENTS_TOTAL) {
    this.#limit = limit;
  }

  add(event: ModuleEvent): boolean {
    const key = `${event.source}\0${event.id}`;
    if (this.#keys.has(key)) return false;
    this.#events.unshift(event);
    this.#keys.add(key);
    while (this.#events.length > this.#limit) {
      const removed = this.#events.pop();
      if (removed) this.#keys.delete(`${removed.source}\0${removed.id}`);
    }
    return true;
  }

  list(): ModuleEvent[] {
    return [...this.#events];
  }

  countForModule(module: string): number {
    const prefix = `${moduleEventSource(module)}/`;
    return this.#events.filter((event) => event.source === moduleEventSource(module) || event.source.startsWith(prefix)).length;
  }
}

async function readWindow(response: Response, windowMs: number): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  const deadline = Date.now() + windowMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), remaining);
      timer.unref?.();
    });
    const result = await Promise.race([reader.read(), expired]);
    if (timer) clearTimeout(timer);
    if (result === "timeout") break;
    if (result.done) break;
    size += result.value.byteLength;
    if (size > MAX_EVENT_BYTES) {
      truncated = true;
      break;
    }
    chunks.push(result.value);
  }
  await reader.cancel().catch(() => undefined);
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

interface StreamResult {
  events: ModuleEvent[];
  invalid: number;
  truncated: boolean;
  error?: IntegrationProbeError;
}

async function fetchEventStream(plan: EndpointPlan, moduleId: string, fetcher: Fetcher, timeoutMs: number, windowMs: number): Promise<StreamResult> {
  if (!plan.ready || !plan.url || !plan.endpoint) return { events: [], invalid: 0, truncated: false, error: plan.error ?? integrationError("unavailable", "Event endpoint is unavailable", { retryable: true }) };
  const controller = new AbortController();
  const killer = setTimeout(() => controller.abort(), timeoutMs + windowMs + 250);
  let response: Response;
  try {
    response = await fetcher(plan.url, {
      signal: controller.signal,
      redirect: "manual",
      headers: { ...plan.headers, accept: "text/event-stream, application/x-ndjson" }
    });
  } catch (error) {
    clearTimeout(killer);
    return { events: [], invalid: 0, truncated: false, error: networkError(error) };
  }
  try {
    if (!response.ok) {
      const body = await readCapped(response, 64 * 1024).catch(() => null);
      if (body !== null) {
        try {
          const fromModule = upstreamModuleError(JSON.parse(body), response.status);
          if (fromModule) return { events: [], invalid: 0, truncated: false, error: fromModule };
        } catch {
          // Use the fixed transport error below.
        }
      }
      const code = response.status === 401 ? "unauthorized" : response.status === 403 ? "forbidden" : "bad_response";
      return { events: [], invalid: 0, truncated: false, error: integrationError(code, "Module refused the event stream", { status: response.status, retryable: response.status >= 500 }) };
    }
    const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    let windowed: { text: string; truncated: boolean };
    try {
      windowed = await readWindow(response, windowMs);
    } catch {
      return { events: [], invalid: 0, truncated: false, error: integrationError("probe_failed", "Event stream could not be read", { retryable: true }) };
    }
    const { text, truncated } = windowed;
    if (type === "text/event-stream") {
      const parsed = parseSseEvents(text, moduleId);
      return { ...parsed, truncated: truncated || parsed.truncated };
    }
    if (type === "application/x-ndjson" || type === "application/jsonl") {
      const parsed = parseNdjsonEvents(text, moduleId);
      return { ...parsed, truncated: truncated || parsed.truncated };
    }
    return { events: [], invalid: 0, truncated, error: integrationError("unsupported_media_type", "Event endpoint did not use SSE or NDJSON", { status: response.status }) };
  } finally {
    clearTimeout(killer);
    controller.abort();
  }
}

export interface ModuleEventCollectorOptions {
  manifests: () => Promise<LoadedModule[]>;
  snapshots: () => Promise<HomeModuleIntegrationSnapshot[]>;
  env: NodeJS.ProcessEnv;
  fetch?: Fetcher;
  timeoutMs?: number;
  eventWindowMs?: number;
  ttlMs?: number;
  now?: () => Date;
  version: string;
}

export interface ModuleEventCollector {
  events(): Promise<HomeIntegrationEventsResponse>;
}

export function createModuleEventCollector(options: ModuleEventCollectorOptions): ModuleEventCollector {
  const now = options.now ?? (() => new Date());
  const log = new IntegrationEventLog();
  const emitHome = (type: string, data: Record<string, JsonValue>) => {
    const event: ModuleEvent = {
      specversion: "1.0",
      id: randomUUID(),
      source: moduleEventSource("home"),
      type,
      time: now().toISOString(),
      datacontenttype: "application/json",
      data
    };
    if (validateModuleEvent(event).length === 0) log.add(event);
  };
  emitHome("home.started.v1", { version: options.version });
  const lastStates = new Map<string, string>();

  function observeStateChanges(snapshots: readonly HomeModuleIntegrationSnapshot[]): void {
    for (const snapshot of snapshots) {
      const previous = lastStates.get(snapshot.id);
      if (previous && previous !== snapshot.status.state) {
        emitHome("home.module-state-observed.v1", {
          module: { id: snapshot.id, version: snapshot.status.version },
          state: snapshot.status.state,
          previousState: previous,
          reason: snapshot.status.reason
        });
      }
      lastStates.set(snapshot.id, snapshot.status.state);
    }
  }

  async function collect(): Promise<HomeIntegrationEventsResponse> {
    const fetcher = options.fetch ?? ((url, init) => fetch(url, init));
    const serviceToken = await readHomeServiceToken(options.env);
    const [loaded, snapshots] = await Promise.all([options.manifests(), options.snapshots()]);
    observeStateChanges(snapshots);
    const timeoutMs = options.timeoutMs ?? 1500;
    const windowMs = options.eventWindowMs ?? 250;
    const sources: IntegrationEventSourceReport[] = [{ module: "home", state: "available", path: null, events: log.countForModule("home"), invalidEvents: 0, truncated: false }];
    await Promise.all(loaded.map(async (item) => {
      const { definition, manifest } = item;
      const usable = manifest && manifest.id === definition.id && manifest.kind === definition.kind ? manifest : null;
      if (definition.kind !== "service" || !usable?.endpoints?.events) {
        sources.push({
          module: definition.id,
          state: item.manifestReport.state === "invalid" ? "invalid" : "not_declared",
          path: null,
          events: 0,
          invalidEvents: 0,
          truncated: false,
          ...(item.manifestReport.state === "invalid" ? { error: integrationError("invalid_manifest", "Module manifest failed contract validation") } : {})
        });
        return;
      }
      const plan = planModuleEndpoint(definition, usable, "events", options.env, serviceToken);
      if (!plan.ready || !plan.endpoint) {
        const error = plan.error ?? integrationError("unavailable", "Event endpoint is unavailable", { retryable: true });
        sources.push({ module: definition.id, state: endpointStateForError(error), path: plan.endpoint?.path ?? null, events: 0, invalidEvents: 0, truncated: false, error });
        return;
      }
      const result = await fetchEventStream(plan, definition.id, fetcher, timeoutMs, windowMs);
      let added = 0;
      for (const event of result.events) if (log.add(event)) added += 1;
      sources.push({
        module: definition.id,
        state: result.error ? endpointStateForError(result.error) : result.invalid > 0 && added === 0 ? "invalid" : "available",
        path: plan.endpoint.path,
        events: added,
        invalidEvents: result.invalid,
        truncated: result.truncated,
        ...(result.error ? { error: result.error } : {})
      });
    }));
    return { schemaVersion: 1, generatedAt: now().toISOString(), mode: "bounded-pull", events: log.list(), sources };
  }

  const cache = new TtlCache(options.ttlMs ?? 2000, collect, now);
  return { events: () => cache.get() };
}
