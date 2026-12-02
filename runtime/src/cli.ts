#!/usr/bin/env node
import { existsSync } from "node:fs";
import { fastTailnetCommand } from "./fast-tailnet.ts";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadRuntimeConfig, publicRuntimeConfig, validateRuntimeConfig, type RuntimeConfig } from "./config.ts";
import { enabledServices, orderForAction, selectServices, type ManagedService } from "./model.ts";
import { collectPortDiagnostics, type PortDiagnostics } from "./ports.ts";
import { architectureSupported, collectResources, collectServiceStatuses, controlServices, formatBytes, nodeVersionSupported } from "./runtime.ts";
import { bindingsForRuntime, provisionServiceTokens, scopedServiceTokenBindings, SERVICE_TOKEN_BINDINGS, type ServiceTokenBinding, type ServiceTokenResult } from "./service-tokens.ts";
import { makeSpawnRunner, showUnit, systemdUserAvailable, unitAutoStartEnabled, userLingerState, type CommandRunner } from "./systemd.ts";

interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIo: Io = {
  out: (text) => console.log(text),
  err: (text) => console.error(text)
};

function usage(): string {
  return `Usage: devmoter <command> [options]
  devmoter start [all|modules|home|security|fast|base|agent|wrapper]     管理対象を依存順に起動
  devmoter stop [同じ選択]                                      管理対象だけを逆順に停止
  devmoter restart [同じ選択]                                   管理対象だけを依存順に再起動
  devmoter status [--json] [選択]                               systemd・ヘルス・異常終了の要約
  devmoter doctor [--json]                                      設定・ポート競合・systemd・boot自動起動・実行環境を検査
  devmoter resources [--json]                                   CPU・メモリ・ストレージ使用量
  devmoter config print|validate|path                           統一ランタイム設定の表示・検査
  devmoter fast-tailnet <FAST専用tailscaledソケット> [--apply]  FAST完全版の接続設定・検証
管理対象外のプロセスは停止しません。unit の導入・更新は devmoter (引数なし) が行います。`;
}

function envFilePath(env: NodeJS.ProcessEnv): string {
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), ".config"), "devmoter-home", "env");
}

function load(env: NodeJS.ProcessEnv): RuntimeConfig {
  return loadRuntimeConfig({ envFile: envFilePath(env), processEnv: env });
}

function configErrors(config: RuntimeConfig) {
  return validateRuntimeConfig(config).filter((issue) => issue.severity === "error");
}

function printIssues(io: Io, issues: ReturnType<typeof validateRuntimeConfig>): void {
  for (const issue of issues) io[issue.severity === "error" ? "err" : "out"](`${issue.severity}: ${issue.message}`);
}

function flags(args: readonly string[]): { json: boolean; preflight: boolean; allowLegacyFast: boolean; positional: string[] } {
  return {
    json: args.includes("--json"),
    preflight: args.includes("--preflight"),
    allowLegacyFast: args.includes("--allow-legacy-fast"),
    positional: args.filter((arg) => !arg.startsWith("--"))
  };
}

function serviceJson(statuses: Awaited<ReturnType<typeof collectServiceStatuses>>) {
  return statuses.map((status) => ({
    id: status.service.id,
    module: status.service.moduleId,
    unit: status.service.unit,
    condition: status.condition,
    abnormal: status.abnormal,
    detail: status.detail,
    systemd: {
      activeState: status.unit.activeState,
      subState: status.unit.subState,
      unitFileState: status.unit.unitFileState,
      result: status.unit.result,
      execMainStatus: status.unit.execMainStatus,
      restarts: status.unit.nRestarts,
      pid: status.unit.execMainPid,
      memoryBytes: status.unit.memoryCurrent,
      cpuSeconds: status.unit.cpuUsageNSec === null ? null : status.unit.cpuUsageNSec / 1_000_000_000
    },
    health: status.health,
    systemctlError: status.systemctlError
  }));
}

function printStatus(io: Io, statuses: Awaited<ReturnType<typeof collectServiceStatuses>>): void {
  const width = Math.max(...statuses.map((status) => status.service.label.length), 4);
  for (const status of statuses) {
    const memory = formatBytes(status.unit.memoryCurrent);
    const cpu = status.unit.cpuUsageNSec === null ? "?" : `${(status.unit.cpuUsageNSec / 1_000_000_000).toFixed(1)}s`;
    const restarts = status.unit.nRestarts ?? 0;
    const mark = status.abnormal ? "!" : " ";
    io.out(`${mark} ${status.service.label.padEnd(width)}  ${status.condition.padEnd(13)} ${status.detail}  mem=${memory} cpu=${cpu} restarts=${restarts}`);
    if (status.systemctlError) io.err(`systemctl: ${status.systemctlError}`);
  }
}

function printTokenResults(io: Io, results: readonly ServiceTokenResult[]): void {
  for (const result of results) {
    if (result.state === "issued") io.out(`security service token issued for ${result.id}`);
    if (result.state === "failed" || result.state === "skipped" || result.detail) io.err(`warning: security service token ${result.id}: ${result.detail ?? result.state}`);
  }
}

function tokenBindingsForServices(services: readonly ManagedService[], config: RuntimeConfig): ServiceTokenBinding[] {
  const modules = new Set(services.map((service) => service.moduleId));
  return scopedServiceTokenBindings(config).filter((binding) =>
    (binding.id === "home" && modules.has("home")) ||
    (binding.id === "fast" && modules.has("fast") && config.modules.fast.enabled.value) ||
    (binding.id === "base" && modules.has("base") && config.modules.base.enabled.value) ||
    (binding.id === "devagent" && modules.has("devagent") && config.modules.agent.enabled.value) ||
    (binding.id === "home-agent-gateway" && (modules.has("home") || modules.has("devagent")))
  );
}

function provisionTokens(config: RuntimeConfig, env: NodeJS.ProcessEnv, io: Io, bindings?: readonly ServiceTokenBinding[]): ServiceTokenResult[] {
  if (!config.security.enabled.value) return [];
  const results = provisionServiceTokens({ config, processEnv: env, ...(bindings ? { bindings } : {}) });
  printTokenResults(io, results);
  return results;
}

function portGate(config: RuntimeConfig, io: Io, allowLegacyFast: boolean, runner: CommandRunner): { ok: boolean; diagnostics: PortDiagnostics } {
  const diagnostics = collectPortDiagnostics(config, { allowLegacyFast, runner });
  for (const conflict of diagnostics.conflicts) {
    io[conflict.severity === "error" ? "err" : "out"](`${conflict.severity}: ${conflict.message}`);
  }
  return { ok: !diagnostics.conflicts.some((conflict) => conflict.severity === "error"), diagnostics };
}

async function controlCommand(action: "start" | "stop" | "restart", args: readonly string[], env: NodeJS.ProcessEnv, io: Io): Promise<number> {
  const config = load(env);
  if (action !== "stop" && configErrors(config).length > 0) {
    printIssues(io, validateRuntimeConfig(config));
    return 1;
  }
  const { positional } = flags(args);
  const selection = selectServices(positional.slice(1), config);
  if (selection.unknown.length > 0) {
    io.err(`unknown service/module: ${selection.unknown.join(", ")}`);
    return 2;
  }
  if (selection.services.length === 0) {
    io.err("選択されたサービスは無効化されているか、管理対象ではありません。");
    return 1;
  }
  const runner = makeSpawnRunner(env);
  if (action !== "stop") provisionTokens(config, env, io, tokenBindingsForServices(selection.services, config));
  if (action !== "stop" && !portGate(config, io, false, runner).ok) {
    io.err("ポート競合を解消してください。管理対象外のプロセスは停止しません。");
    return 1;
  }
  const ordered = orderForAction(selection.services, action);
  const results = controlServices(action, ordered, runner);
  for (const result of results) io[result.ok ? "out" : "err"](result.message);
  return results.every((result) => result.ok) ? 0 : 1;
}

async function statusCommand(args: readonly string[], env: NodeJS.ProcessEnv, io: Io): Promise<number> {
  const config = load(env);
  const { positional, json } = flags(args);
  const selection = selectServices(positional.slice(1), config);
  if (selection.unknown.length > 0) {
    io.err(`unknown service/module: ${selection.unknown.join(", ")}`);
    return 2;
  }
  const statuses = await collectServiceStatuses(selection.services, config, { runner: makeSpawnRunner(env) });
  if (json) io.out(JSON.stringify({ services: serviceJson(statuses) }, null, 2));
  else printStatus(io, statuses);
  return statuses.some((status) => status.abnormal) ? 1 : 0;
}

function doctorChecks(config: RuntimeConfig, env: NodeJS.ProcessEnv, preflight: boolean, allowLegacyFast: boolean, runner: CommandRunner) {
  const issues = validateRuntimeConfig(config);
  const checks: Array<{ id: string; state: "ok" | "warning" | "error"; message: string }> = [];
  for (const issue of issues) checks.push({ id: issue.key ?? "config", state: issue.severity === "error" ? "error" : "warning", message: issue.message });
  if (!issues.some((issue) => issue.severity === "error")) checks.unshift({ id: "config", state: "ok", message: "runtime configuration is valid" });
  checks.push({ id: "node", state: nodeVersionSupported() ? "ok" : "error", message: `Node.js ${process.versions.node} (requires >=22.18)` });
  checks.push({ id: "architecture", state: architectureSupported() ? "ok" : "error", message: `${process.arch} (supported: x64, arm64)` });
  const ports = collectPortDiagnostics(config, { allowLegacyFast, runner });
  for (const conflict of ports.conflicts) checks.push({ id: conflict.assignment, state: conflict.severity === "error" ? "error" : "warning", message: conflict.message });
  if (!ports.conflicts.some((conflict) => conflict.severity === "error")) checks.push({ id: "ports", state: ports.available ? "ok" : "warning", message: ports.available ? "no unmanaged listener conflicts on configured ports" : "live port inspection unavailable" });
  if (!preflight) {
    const systemdAvailable = systemdUserAvailable(runner);
    checks.push({ id: "systemd", state: systemdAvailable ? "ok" : "error", message: systemdAvailable ? "systemd user manager is available" : "systemd user manager is unavailable" });
    const unitDir = path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), ".config"), "systemd", "user");
    const services = enabledServices(config);
    for (const service of services) {
      checks.push({
        id: service.unit,
        state: existsSync(path.join(unitDir, service.unit)) ? "ok" : "warning",
        message: existsSync(path.join(unitDir, service.unit)) ? `${service.unit} is installed` : `${service.unit} is not installed; run devmoter`
      });
    }
    if (systemdAvailable) {
      if (!config.boot.autostart.value) {
        checks.push({ id: "boot-autostart", state: "warning", message: "boot autostart verification is disabled by DEVMOTER_BOOT_AUTOSTART=off; existing lingering and unit enablement are not validated" });
      } else {
        const user = env.USER || env.LOGNAME || "";
        const linger = userLingerState(user, runner);
        checks.push({
          id: "boot-linger",
          state: linger === "enabled" ? "ok" : "error",
          message: linger === "enabled"
            ? "user lingering is enabled for boot-time service startup"
            : `user lingering is ${linger}; run loginctl enable-linger ${user || "<user>"} so user services start after boot`
        });
        const disabled = services.filter((service) => !unitAutoStartEnabled(showUnit(service.unit, runner).properties.unitFileState));
        checks.push({
          id: "boot-autostart",
          state: disabled.length === 0 ? "ok" : "error",
          message: disabled.length === 0
            ? "all enabled services are enabled for systemd user startup"
            : `units not enabled for startup: ${disabled.map((service) => service.unit).join(", ")}; run devmoter to install and enable the managed units`
        });
      }
    }
  }
  return checks;
}

async function doctorCommand(args: readonly string[], env: NodeJS.ProcessEnv, io: Io): Promise<number> {
  const config = load(env);
  const { json, preflight, allowLegacyFast } = flags(args);
  const checks = doctorChecks(config, env, preflight, allowLegacyFast, makeSpawnRunner(env));
  if (json) io.out(JSON.stringify({ checks }, null, 2));
  else for (const check of checks) io[check.state === "error" ? "err" : "out"](`${check.state === "ok" ? "ok" : check.state === "warning" ? "warning" : "error"}: ${check.message}`);
  return checks.some((check) => check.state === "error") ? 1 : 0;
}

async function resourcesCommand(args: readonly string[], env: NodeJS.ProcessEnv, io: Io, repoRoot: string): Promise<number> {
  const config = load(env);
  const report = collectResources(enabledServices(config), { storagePath: repoRoot, runner: makeSpawnRunner(env) });
  if (flags(args).json) {
    io.out(JSON.stringify(report, null, 2));
    return 0;
  }
  io.out(`architecture: ${report.architecture.machine}${report.architecture.supported ? "" : " (unsupported)"}`);
  io.out(`node: ${report.node.version}${report.node.supported ? "" : " (too old)"}`);
  io.out(`memory: available=${formatBytes(report.memory.availableBytes)} total=${formatBytes(report.memory.totalBytes)}`);
  if ("error" in report.storage) io.out(`storage: ${report.storage.error}`);
  else io.out(`storage: available=${formatBytes(report.storage.availableBytes)} total=${formatBytes(report.storage.totalBytes)} (${report.storage.path})`);
  for (const service of report.services) {
    io.out(`${service.unit}: memory=${formatBytes(service.memoryBytes)} cpu=${service.cpuSeconds === null ? "?" : `${service.cpuSeconds.toFixed(1)}s`} restarts=${service.restarts ?? 0}`);
  }
  return report.architecture.supported && report.node.supported ? 0 : 1;
}

function configCommand(args: readonly string[], env: NodeJS.ProcessEnv, io: Io): number {
  const config = load(env);
  const sub = args[1] ?? "print";
  if (sub === "path") {
    io.out(config.envFile);
    return 0;
  }
  if (sub === "validate") {
    const issues = validateRuntimeConfig(config);
    printIssues(io, issues);
    if (issues.length === 0) io.out(`ok: ${config.envFile}`);
    return issues.some((issue) => issue.severity === "error") ? 1 : 0;
  }
  if (sub === "print") {
    io.out(JSON.stringify(publicRuntimeConfig(config), null, 2));
    return 0;
  }
  io.err(`unknown config command: ${sub}`);
  return 2;
}

function provisionTokensCommand(args: readonly string[], env: NodeJS.ProcessEnv, io: Io): number {
  const config = load(env);
  if (!config.security.enabled.value) {
    io.out("security service tokens: skipped because DEVMOTER_SECURITY_AGENT=off");
    return 0;
  }
  const requested = args.slice(1).filter((arg) => !arg.startsWith("--"));
  const unknown = requested.filter((id) => !SERVICE_TOKEN_BINDINGS.some((binding) => binding.id === id));
  if (unknown.length > 0) {
    io.err(`unknown service token binding: ${unknown.join(", ")}`);
    return 2;
  }
  const bindings = requested.length > 0
    ? scopedServiceTokenBindings(config).filter((binding) => requested.includes(binding.id))
    : bindingsForRuntime(config);
  if (requested.some(id => !bindings.some(binding => binding.id === id))) {
    io.err("requested service token binding is not enabled by runtime configuration");
    return 2;
  }
  const results = provisionTokens(config, env, io, bindings);
  return results.some((result) => result.state === "failed") ? 1 : 0;
}

export async function runCli(args: readonly string[], env: NodeJS.ProcessEnv = process.env, io: Io = defaultIo, repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")): Promise<number> {
  const command = args[0];
  if (!command || command === "--help" || command === "-h") {
    io.out(usage());
    return command ? 0 : 2;
  }
  if (command === "start" || command === "stop" || command === "restart") return controlCommand(command, args, env, io);
  if (command === "status") return statusCommand(args, env, io);
  if (command === "doctor") return doctorCommand(args, env, io);
  if (command === "resources") return resourcesCommand(args, env, io, repoRoot);
  if (command === "config") return configCommand(args, env, io);
  if (command === "fast-tailnet") return fastTailnetCommand(args.slice(1), load(env), io);
  if (command === "provision-service-tokens") return provisionTokensCommand(args, env, io);
  io.err(`unknown command: ${command}\n${usage()}`);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
