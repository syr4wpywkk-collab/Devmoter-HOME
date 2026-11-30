import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const {
  validateModuleIntegrationManifest,
} = await import(new URL('../../../packages/contracts/src/integration/index.ts', import.meta.url).href);
const {
  builtinModules,
  validateDefinitionManifestConsistency,
} = await import(new URL('../../../packages/module-registry/src/index.ts', import.meta.url).href);

test('office module manifest is valid contract v1 metadata and consistent with the registry', async () => {
  const manifest = JSON.parse(await readFile(new URL('../devmoter.module.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateModuleIntegrationManifest(manifest), []);
  const definition = builtinModules.find((module) => module.id === 'office');
  assert.ok(definition);
  assert.deepEqual(validateDefinitionManifestConsistency(definition, manifest), []);
});

test('office manifest does not claim deferred or unimplemented integration', async () => {
  const manifest = JSON.parse(await readFile(new URL('../devmoter.module.json', import.meta.url), 'utf8'));
  assert.equal(manifest.endpoints, undefined);
  assert.equal(manifest.api, undefined);
  const capabilities = new Map(manifest.capabilities.map((capability) => [capability.id, capability.status]));
  assert.equal(capabilities.get('docx'), 'not-integrated');
  assert.equal(capabilities.get('base-artifact-metadata'), 'not-integrated');
  assert.equal(capabilities.get('fast-devagent-consumption'), 'not-integrated');
  assert.equal(capabilities.get('editor'), 'planned');
  assert.ok(!JSON.stringify(manifest).match(/api[_-]?key|password|private[_-]?key|bearer/i));
});
