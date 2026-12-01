import type { RuntimeConfig } from "./config.ts";

export type ManagedServiceId = "home" | "security-agent" | "base" | "fast" | "hermes" | "devagent" | "wrapper";

export interface ManagedService {
  id: ManagedServiceId;
  /** Product module in the shared registry. Hermes is an internal component of devagent; HOME is the host product. */
  moduleId: "home" | "security-agent" | "base" | "fast" | "devagent" | "wrapper";
  label: string;
  unit: string;
  healthPath: string;
  port: (config: RuntimeConfig) => number;
  internal?: boolean;
  healthTimeoutMs?: number;
}

export const MANAGED_SERVICES: readonly ManagedService[] = [
  {
    id: "security-agent",
    moduleId: "security-agent",
    label: "Security Agent",
    unit: "devmoter-security.service",
    healthPath: "/v1/health",
    port: (config) => config.security.port.value
  },
  {
    id: "base",
    moduleId: "base",
    label: "BASE",
    unit: "devmoter-home-base.service",
    healthPath: "/v1/health",
    port: (config) => config.modules.base.port.value
  },
  {
    id: "fast",
    moduleId: "fast",
    label: "FAST",
    unit: "devmoter-home-fast.service",
    healthPath: "/api/health",
    healthTimeoutMs: 4500,
    port: (config) => config.modules.fast.port.value
  },
  {
    id: "hermes",
    moduleId: "devagent",
    label: "Hermes engine",
    unit: "devmoter-home-hermes.service",
    healthPath: "/health",
    port: (config) => config.modules.agent.hermesPort.value,
    internal: true
  },
  {
    id: "devagent",
    moduleId: "devagent",
    label: "DevMoter Agent",
    unit: "devmoter-home-agent.service",
    healthPath: "/healthz",
    port: (config) => config.modules.agent.port.value
  },
  {
    id: "wrapper",
    moduleId: "wrapper",
    label: "Wrapper",
    unit: "devmoter-home-wrapper.service",
    healthPath: "/v1/integration/health",
    port: (config) => config.modules.wrapper.port.value
  },
  {
    id: "home",
    moduleId: "home",
    label: "HOME",
    unit: "devmoter-home.service",
    healthPath: "/api/home/v1/health",
    port: (config) => config.home.port.value
  }
];

/** Dependency-first order. Keep the test in runtime/test/model.test.ts pinned to dependencyOrder(catalogModules). */
export const START_ORDER: readonly ManagedServiceId[] = ["security-agent", "base", "fast", "hermes", "devagent", "wrapper", "home"];
export const STOP_ORDER: readonly ManagedServiceId[] = [...START_ORDER].reverse();

export function serviceById(id: string): ManagedService | undefined {
  return MANAGED_SERVICES.find((service) => service.id === id);
}

export function serviceByUnit(unit: string): ManagedService | undefined {
  return MANAGED_SERVICES.find((service) => service.unit === unit);
}

export function isServiceEnabled(service: ManagedService, config: RuntimeConfig): boolean {
  switch (service.id) {
    case "home":
      return true;
    case "security-agent":
      return config.security.enabled.value;
    case "base":
      return config.modules.base.enabled.value;
    case "fast":
      return config.modules.fast.enabled.value;
    case "hermes":
    case "devagent":
      return config.modules.agent.enabled.value;
    case "wrapper":
      return config.modules.wrapper.enabled.value;
  }
}

export function enabledServices(config: RuntimeConfig): ManagedService[] {
  const enabled = MANAGED_SERVICES.filter((service) => isServiceEnabled(service, config));
  return START_ORDER.map((id) => enabled.find((service) => service.id === id)).filter((service): service is ManagedService => service !== undefined);
}

export interface SelectionResult {
  services: ManagedService[];
  unknown: string[];
}

/** Expands user-facing module names. Returned services are always in dependency order, not argument order. */
export function selectServices(selectors: readonly string[], config: RuntimeConfig): SelectionResult {
  const unknown: string[] = [];
  const wanted = new Set<ManagedServiceId>();
  const normalized = selectors.length === 0 ? ["all"] : selectors.map((selector) => selector.toLowerCase());
  for (const selector of normalized) {
    if (selector === "all") {
      for (const service of enabledServices(config)) wanted.add(service.id);
    } else if (selector === "modules") {
      for (const service of enabledServices(config)) if (service.moduleId !== "home" && service.id !== "security-agent") wanted.add(service.id);
    } else if (selector === "home") {
      wanted.add("home");
    } else if (selector === "security" || selector === "security-agent") {
      if (config.security.enabled.value) wanted.add("security-agent");
    } else if (selector === "fast") {
      if (config.modules.fast.enabled.value) wanted.add("fast");
    } else if (selector === "base") {
      if (config.modules.base.enabled.value) wanted.add("base");
    } else if (selector === "agent" || selector === "devagent") {
      if (config.modules.agent.enabled.value) {
        wanted.add("hermes");
        wanted.add("devagent");
      }
    } else if (selector === "hermes") {
      if (config.modules.agent.enabled.value) wanted.add("hermes");
    } else if (selector === "wrapper") {
      if (config.modules.wrapper.enabled.value) wanted.add("wrapper");
    } else {
      unknown.push(selector);
    }
  }
  const enabled = enabledServices(config);
  return {
    services: START_ORDER.map((id) => enabled.find((service) => service.id === id))
      .filter((service): service is ManagedService => service !== undefined && wanted.has(service.id)),
    unknown
  };
}

export function orderForAction(services: readonly ManagedService[], action: "start" | "restart" | "stop"): ManagedService[] {
  const order = action === "stop" ? STOP_ORDER : START_ORDER;
  return order.map((id) => services.find((service) => service.id === id)).filter((service): service is ManagedService => service !== undefined);
}
