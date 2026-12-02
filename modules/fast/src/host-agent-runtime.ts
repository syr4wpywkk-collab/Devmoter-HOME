import { fastAppPath } from "./home-mount-paths.mjs";
import type { SubagentRun } from "./subagent-runtime.mjs";
import { DeviceAuthError, responseError } from "./device-gate.mjs";
import { t, translateServerMessage } from "./i18n";
import { reconnectDelay } from "./reconnect-policy.mjs";

type FleetSnapshot = {
  id: string;
  concurrency: number;
  state: string;
  queued: number;
  runIds: string[];
  errors: Array<{ runId?: string; error?: string }>;
  createdAt: number;
  updatedAt: number;
};

type AgentState = {
  runs: SubagentRun[];
  fleets: FleetSnapshot[];
};

function operationId() {
  return globalThis.crypto?.randomUUID?.() ??
    `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const RETRY_DELAY_MS = 1500;

export class HostAgentRuntime {
  private runs = new Map<string, SubagentRun>();
  private fleets = new Map<string, FleetSnapshot>();
  private listeners = new Set<(run: SubagentRun) => void>();
  private events: EventSource | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;
  private refreshInFlight: Promise<AgentState> | null = null;
  private deviceBlocked: DeviceAuthError | null = null;
  private retryAt = 0;
  private verified = false;
  private generation = 0;
  private disposed = false;
  private lifecycle = new AbortController();

  constructor() {
    const signal = this.lifecycle.signal;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this.resume();
        return;
      }
      // A background tab holds no stream: HTTP/1.1 allows only six per host (#772).
      if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.events?.close();
      this.events = null;
    }, { signal });
    window.addEventListener("pageshow", () => this.resume(), { signal });
    window.addEventListener("devmoter:device-trust-changed", event => {
      const detail = (event as CustomEvent<{ trusted?: boolean; revokedCurrent?: boolean }>).detail;
      if (detail?.revokedCurrent === true) {
        this.invalidate();
        this.pauseForDevice(new DeviceAuthError(t("errors.server.trustedDeviceRevoked"), 401));
      } else if (detail?.trusted === true) {
        this.invalidate();
        this.deviceBlocked = null;
        this.resume();
      }
    }, { signal });
    window.addEventListener("online", () => {
      if (!this.deviceBlocked) this.resume();
    }, { signal });
    window.addEventListener("offline", () => this.disconnectEvents(), { signal });
    // Confirm the server-side trust gate before consuming a streaming connection.
    this.resume();
  }

  private applyState(state: AgentState) {
    this.runs = new Map(
      (Array.isArray(state?.runs) ? state.runs : []).map(run => [String(run.id), run])
    );
    this.fleets = new Map(
      (Array.isArray(state?.fleets) ? state.fleets : []).map(fleet => [String(fleet.id), fleet])
    );
    for (const run of this.runs.values()) {
      for (const listener of this.listeners) listener(run);
    }
    return { runs: this.listRuns(), fleets: this.listFleets() };
  }

  private upsertRun(run: SubagentRun | null | undefined) {
    if (!run?.id) return;
    this.runs.set(String(run.id), run);
    for (const listener of this.listeners) listener(run);
  }

  private connectEvents() {
    if (document.visibilityState === "hidden") return;
    if (this.events || this.deviceBlocked || !this.verified || this.disposed || !navigator.onLine) return;
    const source = new EventSource(fastAppPath("/api/agent-runs/events"));
    this.events = source;
    source.onopen = () => {
      this.reconnectAttempts = 0;
    };
    source.addEventListener("state", event => {
      if (this.events !== source) return;
      try {
        this.applyState(JSON.parse((event as MessageEvent).data));
      } catch {
        // Ignore malformed recovery frames; the next snapshot is authoritative.
      }
    });
    source.onerror = () => {
      if (this.events !== source) return;
      source.close();
      this.events = null;
      this.verified = false;
      // EventSource hides the status: probe once after backing off, then stop on 401/403.
      this.scheduleReconnect();
    };
  }

  private disconnectEvents() {
    this.events?.close();
    this.events = null;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private invalidate() {
    this.generation += 1;
    this.refreshInFlight = null;
    this.verified = false;
    this.disconnectEvents();
  }

  private scheduleReconnect() {
    if (this.disposed || this.deviceBlocked || this.reconnectTimer !== null ||
        !navigator.onLine || document.visibilityState === "hidden") return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.resume();
    }, RETRY_DELAY_MS);
  }

  private async request<T>(url: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers || {});
    if (init.method && init.method !== "GET") {
      headers.set("content-type", "application/json");
      headers.set("x-pocket-operation-id", operationId());
    }
    const response = await fetch(fastAppPath(url), { ...init, headers, cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = translateServerMessage(payload?.error) || t("agentRuntime.requestFailed", { status: response.status });
      if (url === "/api/agent-runs" && (!init.method || init.method === "GET") &&
          (response.status === 401 || response.status === 403)) {
        throw new DeviceAuthError(message, response.status);
      }
      throw responseError(response.status, message);
    }
    return payload as T;
  }

  async refresh() {
    return this.refreshSnapshot(false);
  }

  private async refreshSnapshot(allowBlocked: boolean) {
    if (this.disposed) throw new Error("Agent runtime disposed");
    if (this.deviceBlocked && !allowBlocked) throw this.deviceBlocked;
    if (this.refreshInFlight) return this.refreshInFlight;
    const generation = this.generation;
    this.refreshInFlight = this.request<AgentState>("/api/agent-runs")
      .then(state => {
        if (generation !== this.generation) throw new Error("Agent refresh superseded");
        this.deviceBlocked = null;
        this.retryAt = 0;
        this.verified = true;
        return this.applyState(state);
      })
      .catch(error => {
        if (generation === this.generation && error instanceof DeviceAuthError) this.pauseForDevice(error);
        throw error;
      })
      .finally(() => {
        if (generation === this.generation) this.refreshInFlight = null;
      });
    return this.refreshInFlight;
  }

  // Recheck on a real return to the foreground, not on an automatic retry loop.
  // Another tab may have registered this browser since the previous refusal.
  private resume() {
    if (this.disposed || !navigator.onLine || document.visibilityState === "hidden") return;
    if (this.deviceBlocked && Date.now() < this.retryAt) return;
    const generation = this.generation;
    void this.refreshSnapshot(true).then(() => {
      if (generation === this.generation) this.connectEvents();
    }).catch(() => {
      if (generation === this.generation) this.scheduleReconnect();
    });
  }

  private pauseForDevice(error: DeviceAuthError) {
    this.deviceBlocked = error;
    this.retryAt = Date.now() + RETRY_DELAY_MS;
    this.verified = false;
    this.disconnectEvents();
  }

  subscribe(listener: (run: SubagentRun) => void) {
    this.listeners.add(listener);
    for (const run of this.runs.values()) listener(run);
    return () => this.listeners.delete(listener);
  }

  listRuns() {
    return [...this.runs.values()].map(run => structuredClone(run));
  }

  getRun(id: string) {
    const run = this.runs.get(String(id));
    return run ? structuredClone(run) : null;
  }

  listFleets() {
    return [...this.fleets.values()].map(fleet => structuredClone(fleet));
  }

  getFleet(id: string) {
    const fleet = this.fleets.get(String(id));
    return fleet ? structuredClone(fleet) : null;
  }

  async spawn(spec: Record<string, unknown>) {
    const payload = await this.request<{ run: SubagentRun }>("/api/agent-runs", {
      method: "POST",
      body: JSON.stringify({ spec })
    });
    this.upsertRun(payload.run);
    return payload.run;
  }

  async runFleet(specs: Array<Record<string, unknown>>, options: { id?: string; concurrency?: number } = {}) {
    const payload = await this.request<{ fleet: FleetSnapshot }>("/api/agent-fleets", {
      method: "POST",
      body: JSON.stringify({
        specs,
        id: options.id,
        concurrency: options.concurrency
      })
    });
    this.fleets.set(payload.fleet.id, payload.fleet);
    await this.refresh();
    return payload.fleet;
  }

  async spawnSecondOpinion(parentRunId: string, options: Record<string, unknown> = {}) {
    const payload = await this.request<{ run: SubagentRun }>(
      `/api/agent-runs/${encodeURIComponent(parentRunId)}/second-opinion`,
      { method: "POST", body: JSON.stringify(options) }
    );
    this.upsertRun(payload.run);
    return payload.run;
  }

  async cancel(id: string) {
    const payload = await this.request<{ run: SubagentRun }>(
      `/api/agent-runs/${encodeURIComponent(id)}/cancel`,
      { method: "POST", body: "{}" }
    );
    this.upsertRun(payload.run);
    return payload.run;
  }

  async cancelFleet(id: string) {
    const payload = await this.request<{ fleet: FleetSnapshot }>(
      `/api/agent-fleets/${encodeURIComponent(id)}/cancel`,
      { method: "POST", body: "{}" }
    );
    this.fleets.set(payload.fleet.id, payload.fleet);
    await this.refresh();
    return payload.fleet;
  }

  async respondApproval(id: string, decision: "accept" | "acceptForSession" | "decline" | "cancel") {
    const payload = await this.request<{ run: SubagentRun }>(
      `/api/agent-runs/${encodeURIComponent(id)}/approval`,
      { method: "POST", body: JSON.stringify({ decision }) }
    );
    this.upsertRun(payload.run);
    return payload.run;
  }

  dispose() {
    this.disposed = true;
    this.lifecycle.abort();
    this.invalidate();
    this.listeners.clear();
  }
}
