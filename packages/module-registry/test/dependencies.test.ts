import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dependencyOrder,
  validateDefinitionManifestConsistency,
  validateDependencyVersions,
  validateModuleDependencyGraph,
  type ModuleDefinition
} from "../src/index.ts";

const labels = { ja: "x", en: "x" };
function moduleDef(id: string, dependencies: ModuleDefinition["dependencies"] = [], capabilities = ["core"]): ModuleDefinition {
  return {
    id,
    name: id,
    nav: "projects",
    icon: "code",
    description: labels,
    directory: `modules/${id}`,
    kind: "service",
    capabilities: capabilities.map((id) => ({ id, label: labels, status: "available" })),
    dependencies,
    order: 1
  };
}

test("dependency graph accepts the built-in catalog and orders dependencies first", () => {
  const security = moduleDef("security-agent");
  const fast = moduleDef("fast", [{ module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["core"] }]);
  assert.deepEqual(validateModuleDependencyGraph([fast, security]), []);
  assert.deepEqual(dependencyOrder([fast, security]), ["security-agent", "fast"]);
});

test("dependency graph rejects duplicates, cycles, unknown modules and unknown capabilities", () => {
  const a = moduleDef("a", [{ module: "b", version: "*" }]);
  const b = moduleDef("b", [{ module: "a", version: "*" }]);
  assert.ok(validateModuleDependencyGraph([a, b]).some((i) => i.code === "dependency-cycle"));
  assert.ok(validateModuleDependencyGraph([a, a]).some((i) => i.code === "duplicate-module"));
  assert.ok(validateModuleDependencyGraph([moduleDef("x", [{ module: "missing", version: "*" }])]).some((i) => i.code === "unknown-module"));
  assert.ok(validateModuleDependencyGraph([moduleDef("x", [{ module: "security-agent", version: "*", capabilities: ["missing"] }]), moduleDef("security-agent")]).some((i) => i.code === "unknown-capability"));
});

test("version validation reports missing and incompatible versions while preserving optionality", () => {
  const security = moduleDef("security-agent");
  const fast = moduleDef("fast", [{ module: "security-agent", version: "^0.2.0", optional: true }]);
  const missing = validateDependencyVersions([fast, security], {});
  assert.equal(missing[0]?.code, "missing-version");
  assert.equal(missing[0]?.optional, true);
  assert.deepEqual(validateDependencyVersions([fast, security], { "security-agent": "0.2.1" }), []);
  assert.equal(validateDependencyVersions([fast, security], { "security-agent": "0.3.0" })[0]?.code, "unsatisfied-version");
});

test("registry/manifest consistency catches drift without requiring exact extra capability sets", () => {
  const definition = moduleDef("fast", [{ module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["core"] }]);
  const endpoint = { path: "/v1/integration/health", methods: ["GET"], auth: { scheme: "none" } };
  const manifest = {
    schemaVersion: 1,
    id: "fast",
    name: labels,
    version: "0.2.0",
    kind: "service",
    boundary: {
      process: "separate",
      inbound: "loopback",
      egress: "user-configured",
      authentication: ["own-session"],
      secrets: ["security-agent-broker"],
      telemetry: "disabled"
    },
    endpoints: {
      health: endpoint,
      readiness: { ...endpoint, path: "/v1/integration/readiness" },
      capabilities: { ...endpoint, path: "/v1/integration/capabilities" }
    },
    capabilities: [{ id: "core", status: "available" }, { id: "extra", status: "planned" }],
    dependencies: [{ module: "security-agent", version: "^0.2.0", optional: true, capabilities: ["core"] }]
  };
  assert.deepEqual(validateDefinitionManifestConsistency(definition, manifest), []);
  const drifted = structuredClone(manifest);
  drifted.capabilities[0]!.status = "planned";
  assert.ok(validateDefinitionManifestConsistency(definition, drifted).some((i) => i.code === "capability-status-mismatch"));
  assert.equal(validateDefinitionManifestConsistency(definition, { ...manifest, id: "other" })[0]?.code, "id-mismatch");
  assert.equal(validateDefinitionManifestConsistency(definition, { bad: true })[0]?.code, "invalid-manifest");
});

test("dependency graph rejects duplicate and not-yet-available dependency capabilities", () => {
  const target = {
    ...moduleDef("target"),
    capabilities: [{ id: "core", label: labels, status: "planned" as const }]
  };
  const dependent = moduleDef("dependent", [{ module: "target", version: "*", capabilities: ["core", "core"] }]);
  const issues = validateModuleDependencyGraph([dependent, target]);
  assert.ok(issues.some((i) => i.code === "duplicate-capability"));
  assert.ok(issues.some((i) => i.code === "unavailable-capability"));
});

test("registry planned capabilities may be refined as not-integrated in a module manifest", () => {
  const definition = {
    ...moduleDef("fast"),
    capabilities: [{ id: "core", label: labels, status: "planned" as const }]
  };
  const endpoint = { path: "/v1/integration/health", methods: ["GET"], auth: { scheme: "none" } };
  const manifest = {
    schemaVersion: 1,
    id: "fast",
    name: labels,
    version: "0.2.0",
    kind: "service",
    boundary: {
      process: "separate",
      inbound: "loopback",
      egress: "user-configured",
      authentication: ["own-session"],
      secrets: ["security-agent-broker"],
      telemetry: "disabled"
    },
    endpoints: {
      health: endpoint,
      readiness: { ...endpoint, path: "/v1/integration/readiness" },
      capabilities: { ...endpoint, path: "/v1/integration/capabilities" }
    },
    capabilities: [{ id: "core", status: "not-integrated" }],
    dependencies: []
  };
  assert.deepEqual(validateDefinitionManifestConsistency(definition, manifest), []);
});
