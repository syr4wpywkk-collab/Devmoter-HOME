import { readFileSync } from "node:fs";
import type { PortAssignment, RuntimeConfig } from "./config.ts";
import { runtimePortAssignments } from "./config.ts";
import { spawnRunner, type CommandRunner } from "./systemd.ts";

export interface Listener {
  port: number;
  address: string;
  pid: number | null;
  processName: string | null;
}

export interface PortConflict {
  severity: "error" | "warning";
  port: number;
  assignment: string;
  message: string;
  ownerUnit?: string;
  pid?: number;
  processName?: string;
}

export interface PortDiagnostics {
  available: boolean;
  conflicts: PortConflict[];
  owned: Array<{ port: number; unit: string; pid: number | null }>;
  error?: string;
}

/** Parses `ss -Hltnp` output. Only TCP listeners are relevant to the managed services. */
export function parseSsListeners(text: string): Listener[] {
  const listeners: Listener[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4 || parts[0] !== "LISTEN") continue;
    const local = parts[3] ?? "";
    const match = /:(\d+)$/.exec(local);
    if (!match) continue;
    const pidMatch = /pid=(\d+)/.exec(line);
    const processMatch = /users:\(\("([^"]+)"/.exec(line);
    listeners.push({
      port: Number(match[1]),
      address: local.slice(0, local.length - match[0].length),
      pid: pidMatch ? Number(pidMatch[1]) : null,
      processName: processMatch?.[1] ?? null
    });
  }
  return listeners;
}

export function unitFromCgroup(text: string): string | null {
  const matches = [...text.matchAll(/(?:^|\/)([A-Za-z0-9_.@-]+\.service)(?=\/|$)/gm)];
  return matches.at(-1)?.[1] ?? null;
}

export function cgroupUnitForPid(pid: number, readFile: (path: string) => string = (path) => readFileSync(path, "utf8")): string | null {
  try {
    return unitFromCgroup(readFile(`/proc/${pid}/cgroup`));
  } catch {
    return null;
  }
}

export interface EvaluatePortOptions {
  allowLegacyFast?: boolean;
  resolveUnit?: (pid: number) => string | null;
}

export function evaluatePortAssignments(
  assignments: readonly PortAssignment[],
  listeners: readonly Listener[],
  options: EvaluatePortOptions = {}
): { conflicts: PortConflict[]; owned: Array<{ port: number; unit: string; pid: number | null }> } {
  const conflicts: PortConflict[] = [];
  const owned: Array<{ port: number; unit: string; pid: number | null }> = [];
  const byPort = new Map<number, PortAssignment[]>();
  for (const assignment of assignments) {
    const list = byPort.get(assignment.port) ?? [];
    list.push(assignment);
    byPort.set(assignment.port, list);
  }
  for (const [port, list] of byPort) {
    if (list.length > 1) {
      conflicts.push({
        severity: "error",
        port,
        assignment: list.map((item) => item.key).join(", "),
        message: `${list.map((item) => item.key).join(" and ")} both use port ${port}`
      });
    }
  }

  for (const assignment of assignments) {
    for (const listener of listeners.filter((candidate) => candidate.port === assignment.port)) {
      const ownerUnit = listener.pid === null ? null : (options.resolveUnit?.(listener.pid) ?? null);
      if (ownerUnit === assignment.unit) {
        owned.push({ port: assignment.port, unit: assignment.unit, pid: listener.pid });
        continue;
      }
      if (ownerUnit === "devmoter-fast.service" && options.allowLegacyFast) {
        conflicts.push({
          severity: "warning",
          port: assignment.port,
          assignment: assignment.key,
          ownerUnit,
          ...(listener.pid === null ? {} : { pid: listener.pid }),
          ...(listener.processName === null ? {} : { processName: listener.processName }),
          message: `port ${assignment.port} is held by the legacy devmoter-fast.service; the updater may migrate it, but the CLI will not stop it`
        });
        continue;
      }
      conflicts.push({
        severity: "error",
        port: assignment.port,
        assignment: assignment.key,
        ...(ownerUnit === null ? {} : { ownerUnit }),
        ...(listener.pid === null ? {} : { pid: listener.pid }),
        ...(listener.processName === null ? {} : { processName: listener.processName }),
        message: `port ${assignment.port} needed by ${assignment.label} is already held by ${ownerUnit ?? listener.processName ?? (listener.pid === null ? "another listener" : `pid ${listener.pid}`)}; refusing to stop or replace unmanaged processes`
      });
    }
  }
  return { conflicts, owned };
}

export function collectPortDiagnostics(
  config: RuntimeConfig,
  options: { runner?: CommandRunner; allowLegacyFast?: boolean; resolveUnit?: (pid: number) => string | null } = {}
): PortDiagnostics {
  const runner = options.runner ?? spawnRunner;
  const result = runner("ss", ["-Hltnp"]);
  if (result.status !== 0) {
    return {
      available: false,
      conflicts: [{ severity: "warning", port: 0, assignment: "ss", message: "ss -Hltnp is unavailable; live port ownership could not be inspected" }],
      owned: [],
      error: result.stderr.trim() || `ss exited with ${result.status}`
    };
  }
  const listeners = parseSsListeners(result.stdout);
  const evaluated = evaluatePortAssignments(runtimePortAssignments(config, true), listeners, {
    allowLegacyFast: options.allowLegacyFast,
    resolveUnit: options.resolveUnit ?? cgroupUnitForPid
  });
  return { available: true, conflicts: evaluated.conflicts, owned: evaluated.owned };
}
