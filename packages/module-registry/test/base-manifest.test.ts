import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { builtinModules, validateDefinitionManifestConsistency } from "../src/index.ts";

test("BASE's module-owned manifest matches the HOME registry", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../../modules/base/devmoter.module.json", import.meta.url), "utf8"));
  const definition = builtinModules.find(module => module.id === "base");
  assert.ok(definition);
  assert.deepEqual(validateDefinitionManifestConsistency(definition, manifest), []);
});

test("Wrapper's module-owned manifest matches the HOME registry", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../../modules/wrapper/devmoter.module.json", import.meta.url), "utf8"));
  const definition = builtinModules.find(module => module.id === "wrapper");
  assert.ok(definition);
  assert.deepEqual(validateDefinitionManifestConsistency(definition, manifest), []);
});
