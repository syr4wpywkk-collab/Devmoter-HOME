import { spawnSync } from "node:child_process";

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (command: string, args: readonly string[]) => CommandResult;

export const makeSpawnRunner = (env: NodeJS.ProcessEnv = process.env): CommandRunner => (command, args) => {
  const result = spawnSync(command, [...args], { encoding: "utf8", env });

  return {
    status: typeof result.status === "number" ? result.status : 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error } : {})
  };
};

export const spawnRunner: CommandRunner = makeSpawnRunner();

export function systemctl(args: readonly string[], runner: CommandRunner = spawnRunner): CommandResult {
  return runner("systemctl", ["--user", ...args]);
}

export function systemdUserAvailable(runner: CommandRunner = spawnRunner): boolean {
  const result = systemctl(["show-environment"], runner);
  return result.status === 0 && !/Failed to connect to bus|No medium found/i.test(result.stderr);
}

const SHOW_PROPERTIES = [
  "Id",
  "LoadState",
  "ActiveState",
  "SubState",
  "UnitFileState",
  "Result",
  "ExecMainPID",
  "ExecMainStatus",
  "NRestarts",
  "MemoryCurrent",
  "CPUUsageNSec"
] as const;

export interface UnitProperties {
  id: string;
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  result: string;
  execMainPid: number | null;
  execMainStatus: number | null;
  nRestarts: number | null;
  memoryCurrent: number | null;
  cpuUsageNSec: number | null;
}

function integer(value: string | undefined): number | null {
  if (value === undefined || value === "" || value === "[not set]") return null;
  if (!/^[0-9]+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseSystemctlShow(text: string, fallbackUnit: string): UnitProperties {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    values.set(line.slice(0, at), line.slice(at + 1));
  }
  return {
    id: values.get("Id") || fallbackUnit,
    loadState: values.get("LoadState") || "unknown",
    activeState: values.get("ActiveState") || "unknown",
    subState: values.get("SubState") || "unknown",
    unitFileState: values.get("UnitFileState") || "unknown",
    result: values.get("Result") || "",
    execMainPid: integer(values.get("ExecMainPID")),
    execMainStatus: integer(values.get("ExecMainStatus")),
    nRestarts: integer(values.get("NRestarts")),
    memoryCurrent: integer(values.get("MemoryCurrent")),
    cpuUsageNSec: integer(values.get("CPUUsageNSec"))
  };
}

export function showUnit(unit: string, runner: CommandRunner = spawnRunner): { properties: UnitProperties; error: string | null } {
  const result = systemctl(["show", unit, `--property=${SHOW_PROPERTIES.join(",")}`], runner);
  if (result.status !== 0) {
    return {
      properties: parseSystemctlShow("", unit),
      error: result.stderr.trim() || `systemctl show ${unit} exited with ${result.status}`
    };
  }
  return { properties: parseSystemctlShow(result.stdout, unit), error: null };
}

export interface UnitControlResult {
  unit: string;
  ok: boolean;
  message: string;
}

/** Controls only the explicitly managed units passed by the caller. */
export function controlUnits(action: "start" | "stop" | "restart", units: readonly string[], runner: CommandRunner = spawnRunner): UnitControlResult[] {
  return units.map((unit) => {
    const result = systemctl([action, unit], runner);
    const message = result.status === 0 ? `${action}: ${unit}` : (result.stderr.trim() || result.stdout.trim() || `systemctl ${action} exited with ${result.status}`);
    return { unit, ok: result.status === 0, message };
  });
}

export function unitAutoStartEnabled(unitFileState: string): boolean {
  return unitFileState === "enabled";
}

export type LingerState = "enabled" | "disabled" | "unknown";

export function parseLingerOutput(text: string): LingerState {
  const first = text.trim().split(/\r?\n/, 1)[0]?.trim().toLowerCase() ?? "";
  const value = first.startsWith("linger=") ? first.slice("linger=".length) : first;
  if (["yes", "true", "1"].includes(value)) return "enabled";
  if (["no", "false", "0"].includes(value)) return "disabled";
  return "unknown";
}

export function userLingerState(user: string, runner: CommandRunner = spawnRunner): LingerState {
  if (user.trim() === "") return "unknown";
  const result = runner("loginctl", ["show-user", user, "--property=Linger", "--value"]);
  if (result.status !== 0) return "unknown";
  return parseLingerOutput(result.stdout);
}
