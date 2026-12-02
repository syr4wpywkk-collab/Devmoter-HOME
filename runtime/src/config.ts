import { existsSync, readFileSync } from "node:fs";

export type ConfigSource = "default" | "process" | "file";
export type IssueSeverity = "error" | "warning";

export interface ConfigIssue {
  severity: IssueSeverity;
  message: string;
  key?: string;
}

export interface EnvFileParse {
  values: Record<string, string>;
  issues: ConfigIssue[];
}

export interface RuntimeSetting<T> {
  value: T;
  source: ConfigSource;
}

export interface RuntimeConfig {
  envFile: string;
  home: {
    host: RuntimeSetting<string>;
    port: RuntimeSetting<number>;
    auth: RuntimeSetting<string>;
    allowedHosts: RuntimeSetting<string>;
  };
  security: {
    enabled: RuntimeSetting<boolean>;
    port: RuntimeSetting<number>;
  };
  boot: {
    autostart: RuntimeSetting<boolean>;
  };
  modules: {
    fast: { enabled: RuntimeSetting<boolean>; port: RuntimeSetting<number>; opencodePort: RuntimeSetting<number> };
    base: { enabled: RuntimeSetting<boolean>; port: RuntimeSetting<number> };
    agent: { enabled: RuntimeSetting<boolean>; port: RuntimeSetting<number>; hermesPort: RuntimeSetting<number> };
    wrapper: { enabled: RuntimeSetting<boolean>; port: RuntimeSetting<number> };
  };
  /** Raw values only for orchestration keys. Values are server-side and must never be printed wholesale. */
  settings: Record<string, { value: string; source: ConfigSource }>;
  parseIssues: ConfigIssue[];
  moduleSelectionIssues: ConfigIssue[];
  secretLikeFileKeys: string[];
}

export interface PortAssignment {
  id: "home" | "security-agent" | "fast" | "fast-opencode" | "base" | "hermes" | "devagent" | "wrapper";
  label: string;
  key: string;
  port: number;
  unit: string;
}

export const RUNTIME_ENV_KEYS = [
  "DEVMOTER_HOME_HOST",
  "DEVMOTER_HOME_PORT",
  "DEVMOTER_HOME_AUTH",
  "DEVMOTER_HOME_ALLOWED_HOSTS",
  "DEVMOTER_HOME_MODULES",
  "DEVMOTER_SECURITY_AGENT",
  "DEVMOTER_SECURITY_PORT",
  "DEVMOTER_SECURITY_DIR",
  "DEVMOTER_SECURITY_BIN_DIR",
  "DEVMOTER_SECURITY_AGENT_SIGN_IN_USER",
  "DEVMOTER_SECURITY_CHAT_OWNER",
  "DEVMOTER_HOME_AGENT_SSO",
  "DEVMOTER_BASE_REQUIRE_SECURITY_READS",
  "DEVMOTER_HOME_FAST_FULL_URL",
  "DEVMOTER_HOME_FAST_SSO_ORIGIN",
  "DEVMOTER_HOME_FAST_UI_EXPERIMENTAL",
  "DEVMOTER_HOME_FAST_UI_ORIGIN",
  "DEVMOTER_HOME_FAST_CHAT",
  "DEVMOTER_HOME_FAST_SEND",
  "DEVMOTER_HOME_FAST_INTERRUPT",
  "DEVMOTER_HOME_FAST_DECLINE",
  "DEVMOTER_HOME_FAST_ACCEPT",
  "DEVMOTER_BOOT_AUTOSTART",
  "DEVMOTER_FAST_PORT",
  "DEVMOTER_BASE_PORT",
  "DEVMOTER_AGENT_PORT",
  "DEVMOTER_HERMES_PORT",
  "DEVMOTER_WRAPPER_PORT",
  "OPENCODE_PORT"
] as const;

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\s*=\s*.*$/;
const KEY_CAPTURE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
const LOOPBACK_HOST = /^(localhost|::1|127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})$/;
const SECRET_KEY = /(PASSWORD|PASSKEY|SECRET|TOKEN|API_KEY|PRIVATE_KEY|CREDENTIAL)/;
const SECRET_VALUE_REFERENCE = /(_FILE|_DIR|_PATH)$/;

/** Parses systemd-compatible KEY=value text without evaluating it as shell code. */
export function parseEnvText(text: string): EnvFileParse {
  const values: Record<string, string> = {};
  const issues: ConfigIssue[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    if (!KEY_PATTERN.test(trimmed)) {
      issues.push({ severity: "warning", message: `line ${index + 1}: ignored because it is not KEY=value` });
      return;
    }
    const match = KEY_CAPTURE.exec(trimmed);
    if (!match) return;
    const [, key, rawValue] = match as unknown as [string, string, string];
    let value = rawValue.trim();
    if (value.length >= 2) {
      const quote = value[0];
      if ((quote === '"' || quote === "'") && value.endsWith(quote)) value = value.slice(1, -1);
    }
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      issues.push({ severity: "warning", key, message: `${key}: duplicate assignment; the last value wins` });
    }
    values[key] = value;
  });
  return { values, issues };
}

function numberSetting(raw: { value: string; source: ConfigSource }, fallback: number): RuntimeSetting<number> {
  if (!/^[1-9][0-9]{0,4}$/.test(raw.value)) return { value: fallback, source: raw.source };
  const port = Number(raw.value);
  return { value: port <= 65535 ? port : fallback, source: raw.source };
}

function parseModuleSelection(raw: string): { enabled: Record<"fast" | "base" | "agent" | "wrapper", boolean>; issues: ConfigIssue[] } {
  const enabled = { fast: true, base: true, agent: true, wrapper: true };
  const issues: ConfigIssue[] = [];
  if (raw.trim() === "") return { enabled, issues };
  if (raw.trim().toLowerCase() === "none") return { enabled: { fast: false, base: false, agent: false, wrapper: false }, issues };
  const selected = new Set<string>();
  for (const item of raw.split(/[\s,]+/).filter(Boolean)) {
    const module = item.toLowerCase();
    if (module === "fast" || module === "base" || module === "agent" || module === "devagent" || module === "wrapper") {
      selected.add(module === "devagent" ? "agent" : module);
    } else {
      issues.push({ severity: "error", key: "DEVMOTER_HOME_MODULES", message: `unknown module "${item}" (expected fast, base, agent, wrapper or none)` });
    }
  }
  if (issues.length > 0) return { enabled, issues };
  return {
    enabled: {
      fast: selected.has("fast"),
      base: selected.has("base"),
      agent: selected.has("agent"),
      wrapper: selected.has("wrapper")
    },
    issues
  };
}

export interface LoadRuntimeConfigOptions {
  envFile: string;
  processEnv?: NodeJS.ProcessEnv;
  readFile?: (path: string) => string;
  exists?: (path: string) => boolean;
}

/**
 * Loads the operator-edited runtime configuration. The file wins over process
 * environment so a unit rendered from it cannot be silently overridden by the
 * same file at runtime; process values remain useful for one-off installers
 * when the file does not set a key.
 */
export function loadRuntimeConfig(options: LoadRuntimeConfigOptions): RuntimeConfig {
  const processEnv = options.processEnv ?? process.env;
  const exists = options.exists ?? existsSync;
  const readFile = options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const parsed = exists(options.envFile) ? parseEnvText(readFile(options.envFile)) : { values: {}, issues: [] };

  const raw = (key: string, fallback: string): { value: string; source: ConfigSource } => {
    if (Object.prototype.hasOwnProperty.call(parsed.values, key)) return { value: parsed.values[key] ?? "", source: "file" };
    if (Object.prototype.hasOwnProperty.call(processEnv, key)) return { value: processEnv[key] ?? "", source: "process" };
    return { value: fallback, source: "default" };
  };

  const settings: RuntimeConfig["settings"] = {};
  for (const key of RUNTIME_ENV_KEYS) settings[key] = raw(key, "");
  const modulesRaw = raw("DEVMOTER_HOME_MODULES", "");
  const selection = parseModuleSelection(modulesRaw.value);
  const boolSetting = (key: string, fallback: boolean): RuntimeSetting<boolean> => {
    const value = raw(key, fallback ? "on" : "off").value.trim().toLowerCase();
    return { value: value !== "off", source: raw(key, fallback ? "on" : "off").source };
  };
  const portSetting = (key: string, fallback: number): RuntimeSetting<number> => numberSetting(raw(key, String(fallback)), fallback);

  const securityEnabled = boolSetting("DEVMOTER_SECURITY_AGENT", true);
  const moduleEnabled = (module: "fast" | "base" | "agent" | "wrapper"): RuntimeSetting<boolean> => ({
    value: selection.enabled[module],
    source: modulesRaw.source
  });

  return {
    envFile: options.envFile,
    home: {
      host: { ...raw("DEVMOTER_HOME_HOST", "127.0.0.1") },
      port: portSetting("DEVMOTER_HOME_PORT", 8788),
      auth: { ...raw("DEVMOTER_HOME_AUTH", "off") },
      allowedHosts: { ...raw("DEVMOTER_HOME_ALLOWED_HOSTS", "") }
    },
    security: {
      enabled: securityEnabled,
      port: portSetting("DEVMOTER_SECURITY_PORT", 8795)
    },
    boot: {
      autostart: boolSetting("DEVMOTER_BOOT_AUTOSTART", true)
    },
    modules: {
      fast: {
        enabled: moduleEnabled("fast"),
        port: portSetting("DEVMOTER_FAST_PORT", 8787),
        opencodePort: portSetting("OPENCODE_PORT", 49374)
      },
      base: {
        enabled: moduleEnabled("base"),
        port: portSetting("DEVMOTER_BASE_PORT", 8796)
      },
      agent: {
        enabled: moduleEnabled("agent"),
        port: portSetting("DEVMOTER_AGENT_PORT", 8650),
        hermesPort: portSetting("DEVMOTER_HERMES_PORT", 8642)
      },
      wrapper: {
        enabled: moduleEnabled("wrapper"),
        port: portSetting("DEVMOTER_WRAPPER_PORT", 8791)
      }
    },
    settings,
    parseIssues: parsed.issues,
    moduleSelectionIssues: selection.issues,
    secretLikeFileKeys: Object.keys(parsed.values).filter((key) => SECRET_KEY.test(key) && !SECRET_VALUE_REFERENCE.test(key)).sort()
  };
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOST.test(host);
}

export function runtimePortAssignments(config: RuntimeConfig, enabledOnly = true): PortAssignment[] {
  const assignments: PortAssignment[] = [
    { id: "home", label: "HOME", key: "DEVMOTER_HOME_PORT", port: config.home.port.value, unit: "devmoter-home.service" }
  ];
  if (!enabledOnly || config.security.enabled.value) {
    assignments.push({ id: "security-agent", label: "Security Agent", key: "DEVMOTER_SECURITY_PORT", port: config.security.port.value, unit: "devmoter-security.service" });
  }
  if (!enabledOnly || config.modules.base.enabled.value) {
    assignments.push({ id: "base", label: "BASE", key: "DEVMOTER_BASE_PORT", port: config.modules.base.port.value, unit: "devmoter-home-base.service" });
  }
  if (!enabledOnly || config.modules.fast.enabled.value) {
    assignments.push(
      { id: "fast", label: "FAST", key: "DEVMOTER_FAST_PORT", port: config.modules.fast.port.value, unit: "devmoter-home-fast.service" },
      { id: "fast-opencode", label: "FAST internal OpenCode", key: "OPENCODE_PORT", port: config.modules.fast.opencodePort.value, unit: "devmoter-home-fast.service" }
    );
  }
  if (!enabledOnly || config.modules.agent.enabled.value) {
    assignments.push(
      { id: "hermes", label: "Hermes engine", key: "DEVMOTER_HERMES_PORT", port: config.modules.agent.hermesPort.value, unit: "devmoter-home-hermes.service" },
      { id: "devagent", label: "DevMoter Agent", key: "DEVMOTER_AGENT_PORT", port: config.modules.agent.port.value, unit: "devmoter-home-agent.service" }
    );
  }
  if (!enabledOnly || config.modules.wrapper.enabled.value) {
    assignments.push({ id: "wrapper", label: "Wrapper", key: "DEVMOTER_WRAPPER_PORT", port: config.modules.wrapper.port.value, unit: "devmoter-home-wrapper.service" });
  }
  return assignments;
}

function rawPort(config: RuntimeConfig, key: string): string {
  return config.settings[key]?.value ?? "";
}

export function validateRuntimeConfig(config: RuntimeConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [...config.parseIssues, ...config.moduleSelectionIssues];
  const ports: Array<[string, number]> = [
    ["DEVMOTER_HOME_PORT", config.home.port.value],
    ["DEVMOTER_SECURITY_PORT", config.security.port.value],
    ["DEVMOTER_FAST_PORT", config.modules.fast.port.value],
    ["DEVMOTER_BASE_PORT", config.modules.base.port.value],
    ["DEVMOTER_AGENT_PORT", config.modules.agent.port.value],
    ["DEVMOTER_HERMES_PORT", config.modules.agent.hermesPort.value],
    ["DEVMOTER_WRAPPER_PORT", config.modules.wrapper.port.value],
    ["OPENCODE_PORT", config.modules.fast.opencodePort.value]
  ];
  for (const [key, port] of ports) {
    const rawValue = rawPort(config, key);
    if (rawValue !== "" && (!/^[1-9][0-9]{0,4}$/.test(rawValue) || Number(rawValue) > 65535)) {
      issues.push({ severity: "error", key, message: `${key} must be a TCP port from 1 to 65535` });
    } else if (!Number.isInteger(port) || port < 1 || port > 65535) {
      issues.push({ severity: "error", key, message: `${key} must be a TCP port from 1 to 65535` });
    }
  }
  const seen = new Map<number, string>();
  for (const assignment of runtimePortAssignments(config, true)) {
    const previous = seen.get(assignment.port);
    if (previous) {
      issues.push({ severity: "error", key: assignment.key, message: `${assignment.key} and ${previous} both use port ${assignment.port}` });
    } else {
      seen.set(assignment.port, assignment.key);
    }
  }

  if (!isLoopbackHost(config.home.host.value)) {
    issues.push({ severity: "error", key: "DEVMOTER_HOME_HOST", message: "DEVMOTER_HOME_HOST must be loopback (127.0.0.0/8, ::1 or localhost)" });
  }
  const authMode = config.home.auth.value.trim();
  if (!["off", "required"].includes(authMode)) {
    issues.push({ severity: "error", key: "DEVMOTER_HOME_AUTH", message: "DEVMOTER_HOME_AUTH must be off or required" });
  }
  const securityRaw = rawPort(config, "DEVMOTER_SECURITY_AGENT").trim().toLowerCase();
  if (securityRaw !== "" && !["on", "off"].includes(securityRaw)) {
    issues.push({ severity: "error", key: "DEVMOTER_SECURITY_AGENT", message: "DEVMOTER_SECURITY_AGENT must be on or off" });
  }
  const bootRaw = rawPort(config, "DEVMOTER_BOOT_AUTOSTART").trim().toLowerCase();
  if (bootRaw !== "" && !["on", "off"].includes(bootRaw)) {
    issues.push({ severity: "error", key: "DEVMOTER_BOOT_AUTOSTART", message: "DEVMOTER_BOOT_AUTOSTART must be on or off" });
  }
  if (config.home.allowedHosts.value.trim() !== "" && authMode !== "required") {
    issues.push({ severity: "error", key: "DEVMOTER_HOME_ALLOWED_HOSTS", message: "DEVMOTER_HOME_ALLOWED_HOSTS requires DEVMOTER_HOME_AUTH=required" });
  }
  if (authMode === "required" && !config.security.enabled.value) {
    issues.push({ severity: "error", key: "DEVMOTER_HOME_AUTH", message: "DEVMOTER_HOME_AUTH=required requires the Security Agent" });
  }
  const strictBase = rawPort(config, "DEVMOTER_BASE_REQUIRE_SECURITY_READS");
  if (!["", "0", "1"].includes(strictBase) || (strictBase === "1" && (!config.modules.base.enabled.value || !config.security.enabled.value))) issues.push({ severity: "error", key: "DEVMOTER_BASE_REQUIRE_SECURITY_READS", message: "Strict BASE reads require enabled BASE and Security Agent; use 0 or 1" });
  const agentSso = rawPort(config, "DEVMOTER_HOME_AGENT_SSO");
  if (!["", "0", "1"].includes(agentSso)) issues.push({ severity: "error", key: "DEVMOTER_HOME_AGENT_SSO", message: "DEVMOTER_HOME_AGENT_SSO must be 0 or 1" });
  if (agentSso === "1" && (!config.modules.agent.enabled.value || !config.security.enabled.value || authMode !== "required" || !/^[A-Za-z0-9._-]{1,64}$/.test(rawPort(config, "DEVMOTER_SECURITY_AGENT_SIGN_IN_USER")))) {
    issues.push({ severity: "error", key: "DEVMOTER_HOME_AGENT_SSO", message: "Agent SSO requires enabled Agent and Security Agent, HOME auth=required and an explicit owner" });
  }
  const chatKeys = ["DEVMOTER_HOME_FAST_CHAT", "DEVMOTER_HOME_FAST_SEND", "DEVMOTER_HOME_FAST_INTERRUPT", "DEVMOTER_HOME_FAST_DECLINE", "DEVMOTER_HOME_FAST_ACCEPT"];
  for (const key of chatKeys) {
    if (!["", "0", "1"].includes(rawPort(config, key))) issues.push({ severity: "error", key, message: `${key} must be 0 or 1` });
  }
  if (rawPort(config, "DEVMOTER_HOME_FAST_ACCEPT") === "1" && rawPort(config, "DEVMOTER_HOME_FAST_DECLINE") !== "1") issues.push({ severity: "error", key: "DEVMOTER_HOME_FAST_ACCEPT", message: "FAST approval acceptance requires DEVMOTER_HOME_FAST_DECLINE=1" });
  const chat = rawPort(config, chatKeys[0]!) === "1";
  const mutations = chatKeys.slice(1).some(key => rawPort(config, key) === "1");
  const owner = rawPort(config, "DEVMOTER_SECURITY_CHAT_OWNER");
  const fastOwner = rawPort(config, "DEVMOTER_SECURITY_AGENT_SIGN_IN_USER");
  if (mutations && !chat) issues.push({ severity: "error", key: "DEVMOTER_HOME_FAST_CHAT", message: "FAST chat mutations require DEVMOTER_HOME_FAST_CHAT=1" });
  if (chat && (!config.modules.fast.enabled.value || !config.security.enabled.value || authMode !== "required" ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(owner) || owner !== fastOwner)) {
    issues.push({ severity: "error", key: "DEVMOTER_HOME_FAST_CHAT", message: "FAST chat requires enabled FAST and Security Agent, HOME auth=required and identical explicit Security Agent chat and FAST owners" });
  }
  for (const key of config.secretLikeFileKeys) {
    issues.push({ severity: "warning", key, message: `${key} looks like a secret; the shared runtime env file is non-secret configuration. Keep secrets in module-specific owner-only files.` });
  }
  return issues;
}

export function publicRuntimeConfig(config: RuntimeConfig): Record<string, unknown> {
  return {
    envFile: config.envFile,
    home: {
      host: config.home.host.value,
      port: config.home.port.value,
      auth: config.home.auth.value,
      allowedHosts: config.home.allowedHosts.value ? config.home.allowedHosts.value.split(",").map((host) => host.trim()).filter(Boolean) : []
    },
    securityAgent: {
      enabled: config.security.enabled.value,
      port: config.security.port.value
    },
    boot: {
      autostart: config.boot.autostart.value
    },
    modules: {
      fast: {
        enabled: config.modules.fast.enabled.value,
        port: config.modules.fast.port.value,
        opencodePort: config.modules.fast.opencodePort.value
      },
      base: {
        enabled: config.modules.base.enabled.value,
        port: config.modules.base.port.value
      },
      agent: {
        enabled: config.modules.agent.enabled.value,
        port: config.modules.agent.port.value,
        hermesPort: config.modules.agent.hermesPort.value
      },
      wrapper: {
        enabled: config.modules.wrapper.enabled.value,
        port: config.modules.wrapper.port.value
      }
    },
    sources: Object.fromEntries(Object.entries(config.settings).map(([key, setting]) => [key, setting.source]))
  };
}
