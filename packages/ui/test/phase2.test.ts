import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createInitialModelSelectionState,
  selectModel,
  updateModelFilters,
  getFilteredModels,
  getSelectedModel,
  type ModelOption,
} from '../src/phase2/model-selection.ts';

const SAMPLE_MODELS: ModelOption[] = [
  {
    id: 'local/llama3.2',
    label: 'Llama 3.2 (Local)',
    provider: 'ollama',
    kind: 'local',
    available: true,
    contextWindow: 8192,
  },
  {
    id: 'byok/gpt-4o',
    label: 'GPT-4o (BYOK)',
    provider: 'openai',
    kind: 'byok',
    available: true,
    contextWindow: 128000,
  },
  {
    id: 'byok/claude-unavailable',
    label: 'Claude (Unavailable)',
    provider: 'anthropic',
    kind: 'byok',
    available: false,
  },
];

test('Phase 2 CSS tokens and responsive stylesheets contain expected definitions', () => {
  const tokensCss = readFileSync(
    resolve(import.meta.dirname, '../src/phase2/tokens.css'),
    'utf8'
  );
  const responsiveCss = readFileSync(
    resolve(import.meta.dirname, '../src/phase2/responsive.css'),
    'utf8'
  );

  assert.match(tokensCss, /--dm-bg-canvas:/);
  assert.match(tokensCss, /--dm-accent-primary:/);
  assert.match(tokensCss, /\[data-theme="dark"\]/);

  assert.match(responsiveCss, /\.dm-shell\s*\{/);
  assert.match(responsiveCss, /@media\s*\(min-width:\s*768px\)/);
  assert.match(responsiveCss, /@media\s*\(min-width:\s*1024px\)/);
});

test('createInitialModelSelectionState selects requested default or first available model', () => {
  const stateDefault = createInitialModelSelectionState(SAMPLE_MODELS, 'byok/gpt-4o');
  assert.equal(stateDefault.selectedModelId, 'byok/gpt-4o');
  assert.equal(getSelectedModel(stateDefault)?.provider, 'openai');

  const stateFallback = createInitialModelSelectionState(
    SAMPLE_MODELS,
    'byok/claude-unavailable'
  );
  assert.equal(stateFallback.selectedModelId, 'local/llama3.2');

  const emptyState = createInitialModelSelectionState([]);
  assert.equal(emptyState.selectedModelId, null);
  assert.equal(getSelectedModel(emptyState), null);
});

test('selectModel updates only when target model exists and is available', () => {
  const initial = createInitialModelSelectionState(SAMPLE_MODELS);
  const updated = selectModel(initial, 'byok/gpt-4o');
  assert.equal(updated.selectedModelId, 'byok/gpt-4o');

  const ignoredUnavailable = selectModel(updated, 'byok/claude-unavailable');
  assert.equal(ignoredUnavailable, updated);

  const ignoredMissing = selectModel(updated, 'non-existent');
  assert.equal(ignoredMissing, updated);
});

test('updateModelFilters and getFilteredModels filter by query and provider kind', () => {
  const initial = createInitialModelSelectionState(SAMPLE_MODELS);

  const localOnly = updateModelFilters(initial, { providerFilter: 'local' });
  assert.deepEqual(
    getFilteredModels(localOnly).map((m) => m.id),
    ['local/llama3.2']
  );

  const searchByok = updateModelFilters(initial, {
    providerFilter: 'byok',
    searchQuery: 'gpt',
  });
  assert.deepEqual(
    getFilteredModels(searchByok).map((m) => m.id),
    ['byok/gpt-4o']
  );
});
