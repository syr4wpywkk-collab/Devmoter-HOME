export type ModelProviderKind = 'local' | 'byok';

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  kind: ModelProviderKind;
  available: boolean;
  contextWindow?: number;
  description?: string;
}

export interface ModelSelectionState {
  options: readonly ModelOption[];
  selectedModelId: string | null;
  searchQuery: string;
  providerFilter: ModelProviderKind | 'all';
}

/**
 * Creates the initial model selection state, picking either the requested
 * default model (if available) or the first available model.
 */
export function createInitialModelSelectionState(
  options: readonly ModelOption[],
  defaultModelId?: string
): ModelSelectionState {
  const requested = defaultModelId
    ? options.find((opt) => opt.id === defaultModelId && opt.available)
    : undefined;
  const fallback = options.find((opt) => opt.available);

  return {
    options: [...options],
    selectedModelId: requested?.id ?? fallback?.id ?? null,
    searchQuery: '',
    providerFilter: 'all',
  };
}

/**
 * Selects a model by ID if it exists and is marked available.
 * Returns the previous state unchanged when the target is missing or unavailable.
 */
export function selectModel(
  state: ModelSelectionState,
  modelId: string
): ModelSelectionState {
  const target = state.options.find((opt) => opt.id === modelId && opt.available);
  if (!target || target.id === state.selectedModelId) {
    return state;
  }

  return {
    ...state,
    selectedModelId: target.id,
  };
}

/**
 * Updates the search query and/or provider filter on the selection state.
 */
export function updateModelFilters(
  state: ModelSelectionState,
  updates: {
    searchQuery?: string;
    providerFilter?: ModelProviderKind | 'all';
  }
): ModelSelectionState {
  return {
    ...state,
    searchQuery: updates.searchQuery ?? state.searchQuery,
    providerFilter: updates.providerFilter ?? state.providerFilter,
  };
}

/**
 * Returns the list of model options matching the current search query and provider filter.
 */
export function getFilteredModels(state: ModelSelectionState): ModelOption[] {
  const query = state.searchQuery.trim().toLowerCase();

  return state.options.filter((opt) => {
    if (state.providerFilter !== 'all' && opt.kind !== state.providerFilter) {
      return false;
    }
    if (!query) {
      return true;
    }
    return (
      opt.label.toLowerCase().includes(query) ||
      opt.provider.toLowerCase().includes(query) ||
      opt.id.toLowerCase().includes(query)
    );
  });
}

/**
 * Returns the currently selected ModelOption, or null if none is selected.
 */
export function getSelectedModel(state: ModelSelectionState): ModelOption | null {
  if (!state.selectedModelId) {
    return null;
  }
  return state.options.find((opt) => opt.id === state.selectedModelId) ?? null;
}
