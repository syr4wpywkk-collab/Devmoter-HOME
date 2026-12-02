/**
 * Office AI reasoning model policy (#148).
 * Filters models to reasoning/thinking-capable models based on capability metadata,
 * never by model name alone, and validates Office AI requests server-side.
 */

const NON_REASONING_MODES = new Set(["off", "none", "disabled", "false"]);

function hasReasoningModes(modes) {
  if (!Array.isArray(modes)) return false;
  return modes.some((mode) => {
    const normalized = String(mode || "").trim().toLowerCase();
    return normalized.length > 0 && !NON_REASONING_MODES.has(normalized);
  });
}

function resolveModelEntry(provider, modelOrId) {
  if (!modelOrId) return null;
  if (typeof modelOrId === "object") return modelOrId;
  const id = String(modelOrId);
  if (Array.isArray(provider?.modelSpecs)) {
    const found = provider.modelSpecs.find((m) => m && (m.id === id || m.name === id));
    if (found) return found;
  }
  if (Array.isArray(provider?.models)) {
    const found = provider.models.find((m) =>
      typeof m === "object" ? m && (m.id === id || m.name === id) : m === id,
    );
    if (found && typeof found === "object") return found;
  }
  const capMap = provider?.modelCapabilities || provider?.capabilitiesByModel;
  if (capMap && typeof capMap === "object" && capMap[id]) {
    return { id, capabilities: capMap[id] };
  }
  return { id };
}

/**
 * Returns true if the given model (with optional provider context) supports reasoning/thinking.
 * Unknown or missing capability metadata returns false (fail-closed).
 */
export function isReasoningCapableModel(provider, modelOrId) {
  const entry = resolveModelEntry(provider, modelOrId);
  if (!entry) return false;

  const caps = entry.capabilities;
  if (caps && typeof caps === "object") {
    const r = caps.reasoning;
    if (r === true) return true;
    if (r === false) return false;
    if (r && typeof r === "object") {
      if (r.thinking === true || r.supported === true || r.toggleOnly === true) return true;
      if (Array.isArray(r.efforts) && r.efforts.length > 0) return true;
    }
    if (caps.thinking === true) return true;
  }

  if (entry.reasoning === true || entry.thinking === true) return true;
  if (entry.enableThinking === true || entry.thinkingMandatory === true) return true;
  if (hasReasoningModes(entry.reasoningModes)) return true;

  // Fallback to provider-level reasoningModes only if model has no explicit negative capability
  if (provider && hasReasoningModes(provider.reasoningModes)) {
    if (caps?.reasoning === false || entry.reasoning === false || entry.thinking === false) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Filters a list of providers to only those with at least one reasoning-capable model,
 * keeping only reasoning-capable models on each provider.
 */
export function filterReasoningProviders(providers) {
  if (!Array.isArray(providers)) return [];
  const filtered = [];
  for (const provider of providers) {
    if (!provider || typeof provider !== "object") continue;
    const rawModels = Array.isArray(provider.models) ? provider.models : [];
    const models = rawModels.filter((m) => isReasoningCapableModel(provider, m));
    if (models.length === 0) continue;
    filtered.push({ ...provider, models });
  }
  return filtered;
}

/**
 * Resolves the reasoning configuration to apply to an Office AI request.
 */
export function resolveReasoningConfig(provider, modelOrId) {
  const entry = resolveModelEntry(provider, modelOrId);
  if (!isReasoningCapableModel(provider, entry)) {
    return { supported: false, toggleable: false };
  }
  const r = entry?.capabilities?.reasoning;
  const toggleOnly = Boolean(r && typeof r === "object" && r.toggleOnly);
  const enableThinking = Boolean(entry?.enableThinking || toggleOnly);
  const defaultEffort =
    (r && typeof r === "object" && typeof r.defaultEffort === "string" && r.defaultEffort) ||
    (Array.isArray(r?.efforts) && r.efforts.length > 0 ? r.efforts[0] : undefined);

  return {
    supported: true,
    toggleable: enableThinking || Boolean(r && typeof r === "object" && r.disableField),
    reasoningMode: defaultEffort || (hasReasoningModes(provider?.reasoningModes) ? "auto" : undefined),
    extraBody: enableThinking ? { enable_thinking: true } : undefined,
  };
}

/**
 * Validates an Office AI request server-side. Throws an error with status=400 if invalid.
 */
export function validateOfficeReasoningRequest({ providers, providerId, modelId }) {
  const list = Array.isArray(providers) ? providers : [];
  const provider = list.find((p) => p && p.id === providerId);
  if (!provider) {
    throw Object.assign(new Error("指定されたAIプロバイダーが利用できません。"), { status: 400 });
  }
  if (!modelId || !isReasoningCapableModel(provider, modelId)) {
    throw Object.assign(
      new Error("Office AIでは推論（reasoning/thinking）対応モデルのみ利用できます。推論対応モデルを選択してください。"),
      { status: 400 },
    );
  }
  return resolveReasoningConfig(provider, modelId);
}

/**
 * Picks valid reasoning-capable provider/model from saved preferences.
 * Clears saved model if it is not reasoning-capable (no implicit fallback).
 */
export function pickOfficeModelSelection({ providers, savedProviderId, savedModelId }) {
  const available = filterReasoningProviders(providers);
  if (available.length === 0) {
    return { availableProviders: [], providerId: "", modelId: "", clearedSavedModel: Boolean(savedModelId) };
  }
  const provider = available.find((p) => p.id === savedProviderId) || available[0];
  const modelIds = provider.models.map((m) => (typeof m === "object" ? m.id : m));
  const savedValid = Boolean(savedModelId && modelIds.includes(savedModelId));
  return {
    availableProviders: available,
    providerId: provider.id,
    modelId: savedValid ? savedModelId : "",
    clearedSavedModel: Boolean(savedModelId && !savedValid),
  };
}
