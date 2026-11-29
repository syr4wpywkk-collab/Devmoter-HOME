import { test } from "node:test";
import assert from "node:assert/strict";
import { builtinModules, createModuleRegistry, ModuleRegistryError, summarizeModules, type ModuleDefinition } from "../src/index.ts";

const sample: ModuleDefinition = {
  id: "sample",
  name: "Sample",
  nav: "projects",
  icon: "code",
  description: { ja: "サンプル", en: "Sample" },
  directory: "modules/sample",
  kind: "library",
  capabilities: [{ id: "x", label: { ja: "x", en: "x" }, status: "planned" }],
  order: 99
};

test("built-in registry has the six DevMoter foundations in order", () => {
  const ids = createModuleRegistry(builtinModules).list().map((m) => m.id);
  assert.deepEqual(ids, ["fast", "devagent", "base", "office", "math-engine", "security-agent"]);
});

test("Security Agent is a loopback service and claims only what ships", () => {
  const security = createModuleRegistry(builtinModules).get("security-agent");
  assert.equal(security?.kind, "service");
  assert.equal(security?.health?.urlEnv, "DEVMOTER_HOME_SECURITY_URL");
  const available = security?.capabilities.filter((c) => c.status === "available").map((c) => c.id);
  assert.deepEqual(available, ["permissions", "recovery", "detection"]);
});

test("a new module registers without touching existing ones", () => {
  const registry = createModuleRegistry(builtinModules);
  registry.register(sample);
  assert.equal(registry.list().at(-1)?.id, "sample");
  assert.equal(registry.byNav("projects")?.id, "sample");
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
