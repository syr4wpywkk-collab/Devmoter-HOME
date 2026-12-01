import { test } from "node:test";
import assert from "node:assert/strict";
import { builtinModules, catalogModules, createModuleRegistry, dependencyOrder, ModuleRegistryError, summarizeModules, validateModuleDependencyGraph, wrapperModule, type ModuleDefinition } from "../src/index.ts";

const sample: ModuleDefinition = {
  id: "sample",
  name: "Sample",
  nav: "activity",
  icon: "code",
  description: { ja: "サンプル", en: "Sample" },
  directory: "modules/sample",
  kind: "library",
  capabilities: [{ id: "x", label: { ja: "x", en: "x" }, status: "planned" }],
  order: 99
};

test("built-in registry has the seven DevMoter foundations in order", () => {
  const ids = createModuleRegistry(builtinModules).list().map((m) => m.id);
  assert.deepEqual(ids, ["fast", "devagent", "base", "office", "math-engine", "security-agent", "wrapper"]);
  assert.deepEqual(validateModuleDependencyGraph(builtinModules), []);
  assert.ok(dependencyOrder(builtinModules).indexOf("security-agent") < dependencyOrder(builtinModules).indexOf("fast"));
  assert.ok(dependencyOrder(builtinModules).indexOf("base") < dependencyOrder(builtinModules).indexOf("fast"));
  assert.ok(dependencyOrder(builtinModules).indexOf("security-agent") < dependencyOrder(builtinModules).indexOf("wrapper"));
});

test("Security Agent is a loopback service and claims only what ships", () => {
  const security = createModuleRegistry(builtinModules).get("security-agent");
  assert.equal(security?.kind, "service");
  assert.equal(security?.health?.urlEnv, "DEVMOTER_HOME_SECURITY_URL");
  const available = security?.capabilities.filter((c) => c.status === "available").map((c) => c.id);
  assert.deepEqual(available, ["permissions", "recovery", "secrets", "logins", "detection", "countermeasures"]);
});

test("a new module registers without touching existing ones", () => {
  const registry = createModuleRegistry(builtinModules);
  registry.register(sample);
  assert.equal(registry.list().at(-1)?.id, "sample");
  assert.equal(registry.byNav("activity")?.id, "sample");
  assert.equal(registry.byNav("projects")?.id, "wrapper");
});

test("duplicates and unsafe definitions are rejected", () => {
  const registry = createModuleRegistry(builtinModules);
  assert.throws(() => registry.register({ ...sample, id: "fast" }), ModuleRegistryError);
  assert.throws(() => registry.register({ ...sample, nav: "development" }), ModuleRegistryError);
  assert.throws(() => registry.register({ ...sample, id: "Bad ID" }), ModuleRegistryError);
  assert.throws(() => registry.register({ ...sample, directory: "modules/../etc" }), ModuleRegistryError);
  assert.throws(() => registry.register({ ...sample, directory: "/etc" }), ModuleRegistryError);
  assert.throws(() => registry.register({ ...sample, health: { urlEnv: "X_URL", path: "/h" } }), ModuleRegistryError);
  assert.throws(
    () => registry.register({ ...sample, kind: "service", health: { urlEnv: "X_URL", path: "../h" } }),
    ModuleRegistryError
  );
  assert.throws(
    () => registry.register({ ...sample, kind: "service", health: { urlEnv: "bad-env", path: "/h" } }),
    ModuleRegistryError
  );
  for (const timeoutMs of [0, 99.5, 4001]) {
    assert.throws(
      () => registry.register({ ...sample, kind: "service", health: { urlEnv: "DEVMOTER_HOME_X_URL", path: "/h", timeoutMs } }),
      ModuleRegistryError
    );
  }
});

test("summary counts states", () => {
  const at = new Date(0).toISOString();
  const summary = summarizeModules([
    { id: "a", state: "running", reason: "healthy", version: null, openUrl: null, checkedAt: at },
    { id: "b", state: "stopped", reason: "connection-refused", version: null, openUrl: null, checkedAt: at },
    { id: "c", state: "running", reason: "healthy", version: null, openUrl: null, checkedAt: at }
  ]);
  assert.equal(summary.total, 3);
  assert.equal(summary.running, 2);
  assert.equal(summary.byState.stopped, 1);
});

test("catalog activates Wrapper in HOME with a loopback integration health endpoint", () => {
  assert.equal(createModuleRegistry(builtinModules).get("wrapper")?.id, "wrapper");
  assert.equal(catalogModules.at(-1)?.id, "wrapper");
  assert.equal(wrapperModule.health?.urlEnv, "DEVMOTER_HOME_WRAPPER_URL");
  assert.equal(wrapperModule.health?.path, "/v1/integration/health");
  assert.deepEqual(validateModuleDependencyGraph(catalogModules), []);
});

test("registered definitions are deeply frozen against accidental mutation", () => {
  const registry = createModuleRegistry(builtinModules);
  const fast = registry.get("fast");
  assert.equal(Object.isFrozen(fast), true);
  assert.equal(Object.isFrozen(fast?.capabilities), true);
  assert.equal(Object.isFrozen(fast?.capabilities[0]), true);
  assert.equal(Object.isFrozen(fast?.dependencies?.[0]), true);
  assert.equal(Object.isFrozen(builtinModules.find((module) => module.id === "fast")?.capabilities), false);
});

test("health paths reject encoded traversal and backslashes", () => {
  const registry = createModuleRegistry(builtinModules);
  for (const path of ["/v1/%2e%2e/admin", "/v1/\\admin", "//v1/admin"]) {
    assert.throws(
      () => registry.register({ ...sample, kind: "service", health: { urlEnv: "DEVMOTER_HOME_X_URL", path } }),
      ModuleRegistryError
    );
  }
});
