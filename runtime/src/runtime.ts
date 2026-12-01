import { statfsSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { readFileSync } from "node:fs";
import type { RuntimeConfig } from "./config.ts";
import type { ManagedService } from "./model.ts";
import { controlUnits, showUnit, spawnRunner, type CommandRunner, type UnitControlResult, type UnitProperties } from "./systemd.ts";

export type HealthState = "ok" | "auth-required" | "redirect" | "error" | "timeout" | "unreachable";
export type ServiceCondition = "running" | "starting" | "unhealthy" | "failed" | "stopped" | "not-installed" | "unknown";

export interface HealthProbeResult {
  state: HealthState;
  status?: number;
  detail?: string;
}

export async function probeHttp(url: string, fetchImpl: typeof fetch = fetch, timeoutMs = 1200): Promise<HealthProbeResult> {
  try {
    const response = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    void response.body?.cancel().catch(() => {});
    if (response.status >= 200 && response.status < 300) return { state: "ok", status: response.status };
    if (response.status === 401 || response.status === 403) return { state: "auth-required", status: response.status };
    if (response.status >= 300 && response.status < 400) return { state: "redirect", status: response.status };
    return { state: "error", status: response.status };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { state: name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable", detail: name || "error" };
  }
}

export interface ServiceStatus {
  service: ManagedService;
  unit: UnitProperties;
  health: HealthProbeResult | null;
  condition: ServiceCondition;
  abnormal: boolean;
  detail: string;
  systemctlError: string | null;
}

export function classifyService(service: ManagedService, unit: UnitProperties, health: HealthProbeResult | null): Pick<ServiceStatus, "condition" | "abnormal" | "detail"> {
  if (unit.loadState === "not-found") return { condition: "not-installed", abnormal: false, detail: "unit is not installed" };
  if (unit.activeState === "failed") return { condition: "failed", abnormal: true, detail: `systemd failure (result=${unit.result || "unknown"}, exit=${unit.execMainStatus ?? "unknown"})` };
  if (unit.activeState === "activating") return { condition: "starting", abnormal: false, detail: `systemd state ${unit.subState}` };
  if (unit.activeState === "active") {
    if (health && ["error", "timeout", "unreachable", "redirect"].includes(health.state)) {
      return { condition: "unhealthy", abnormal: true, detail: `process is active but ${service.healthPath} is ${health.state}${health.status ? ` (HTTP ${health.status})` : ""}` };
    }
    return { condition: "running", abnormal: false, detail: health ? `health ${health.state}${health.status ? ` (HTTP ${health.status})` : ""}` : "process is active" };
  }
  if (unit.activeState === "inactive") {
    if ((unit.result && unit.result !== "success") || (unit.execMainStatus !== null && unit.execMainStatus !== 0)) {
      return { condition: "failed", abnormal: true, detail: `last exit was abnormal (result=${unit.result || "unknown"}, exit=${unit.execMainStatus ?? "unknown"}, restarts=${unit.nRestarts ?? 0})` };
    }
    return { condition: "stopped", abnormal: false, detail: `inactive (${unit.unitFileState})` };
  }
  return { condition: "unknown", abnormal: true, detail: `unexpected systemd state ${unit.activeState}/${unit.subState}` };
}

export function serviceUrl(service: ManagedService, config: RuntimeConfig): string {
  const configured = service.id === "home" ? config.home.host.value : "127.0.0.1";
  const host = configured.includes(":") ? `[${configured}]` : configured;
  return `http://${host}:${service.port(config)}${service.healthPath}`;
}

export async function collectServiceStatuses(
  services: readonly ManagedService[],
  config: RuntimeConfig,
  options: { runner?: CommandRunner; fetchImpl?: typeof fetch } = {}
): Promise<ServiceStatus[]> {
  const runner = options.runner ?? spawnRunner;
  const fetchImpl = options.fetchImpl ?? fetch;
  return Promise.all(services.map(async (service) => {
    const shown = showUnit(service.unit, runner);
    let health: HealthProbeResult | null = null;
    if (shown.properties.activeState === "active") health = await probeHttp(serviceUrl(service, config), fetchImpl, service.healthTimeoutMs ?? 1200);
    const classified = classifyService(service, shown.properties, health);
    return { service, unit: shown.properties, health, systemctlError: shown.error, ...classified };
  }));
}

export function controlServices(
  action: "start" | "stop" | "restart",
  services: readonly ManagedService[],
  runner: CommandRunner = spawnRunner
): UnitControlResult[] {
  return controlUnits(action, services.map((service) => service.unit), runner);
}

export interface ResourcesReport {
  architecture: { machine: string; supported: boolean };
  node: { version: string; supported: boolean };
  memory: { totalBytes: number; availableBytes: number | null; freeBytes: number };
  storage: { path: string; totalBytes: number; availableBytes: number } | { path: string; error: string };
  services: Array<{ unit: string; memoryBytes: number | null; cpuSeconds: number | null; restarts: number | null }>;
}

export function nodeVersionSupported(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 18);
}

export function architectureSupported(machine = process.arch): boolean {
  return machine === "x64" || machine === "arm64";
}

function memAvailable(): number | null {
  try {
    const line = readFileSync("/proc/meminfo", "utf8").split("\n").find((item) => item.startsWith("MemAvailable:"));
    const match = /(\d+)\s+kB/.exec(line ?? "");
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

export function collectResources(
  services: readonly ManagedService[],
  options: { runner?: CommandRunner; storagePath?: string } = {}
): ResourcesReport {
  const runner = options.runner ?? spawnRunner;
  const storagePath = options.storagePath ?? process.cwd();
  let storage: ResourcesReport["storage"];
  try {
    const stats = statfsSync(storagePath);
    storage = { path: storagePath, totalBytes: Number(stats.blocks) * Number(stats.bsize), availableBytes: Number(stats.bavail) * Number(stats.bsize) };
  } catch (error) {
    storage = { path: storagePath, error: error instanceof Error ? error.message : String(error) };
  }
  return {
    architecture: { machine: process.arch, supported: architectureSupported() },
    node: { version: process.versions.node, supported: nodeVersionSupported() },
    memory: { totalBytes: totalmem(), availableBytes: memAvailable(), freeBytes: freemem() },
    storage,
    services: services.map((service) => {
      const { properties } = showUnit(service.unit, runner);
      return {
        unit: service.unit,
        memoryBytes: properties.memoryCurrent,
        cpuSeconds: properties.cpuUsageNSec === null ? null : properties.cpuUsageNSec / 1_000_000_000,
        restarts: properties.nRestarts
      };
    })
  };
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "?";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}
