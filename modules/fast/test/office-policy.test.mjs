import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isReasoningCapableModel,
  filterReasoningProviders,
  resolveReasoningConfig,
  validateOfficeReasoningRequest,
  pickOfficeModelSelection,
} from "../server/office/reasoning.mjs";
import {
  normalizeOfficeFormat,
  isFormatMismatch,
  planFormatSwitch,
  getFormatAiDefault,
} from "../src/office-format-switch.mjs";

describe("Office AI reasoning policy (#148)", () => {
  const providers = [
    {
      id: "qwen",
      name: "Qwen",
      models: ["qwen3.8-max", "qwen3.7-plus", "non-reasoning-pro"],
      modelSpecs: [
        {
          id: "qwen3.8-max",
          capabilities: { reasoning: { thinking: true, efforts: ["low", "medium", "xhigh"], defaultEffort: "xhigh" } },
        },
        {
          id: "qwen3.7-plus",
          capabilities: { reasoning: { thinking: true, toggleOnly: true, disableField: "enable_thinking" } },
          enableThinking: true,
        },
        {
          id: "non-reasoning-pro",
          capabilities: { reasoning: false },
        },
      ],
    },
    {
      id: "legacy",
      name: "Legacy",
      models: ["legacy-pro", "legacy-flash"],
    },
  ];

  it("identifies reasoning-capable models by capability metadata, not name", () => {
    assert.equal(isReasoningCapableModel(providers[0], "qwen3.8-max"), true);
    assert.equal(isReasoningCapableModel(providers[0], "qwen3.7-plus"), true);
    assert.equal(isReasoningCapableModel(providers[0], "non-reasoning-pro"), false);
    assert.equal(isReasoningCapableModel(providers[1], "legacy-pro"), false);
    assert.equal(isReasoningCapableModel(providers[1], "legacy-flash"), false);
  });

  it("filters out non-reasoning models and providers with zero reasoning models", () => {
    const filtered = filterReasoningProviders(providers);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, "qwen");
    assert.deepEqual(filtered[0].models, ["qwen3.8-max", "qwen3.7-plus"]);
  });

  it("resolves reasoning config including toggleable models", () => {
    const cfgMax = resolveReasoningConfig(providers[0], "qwen3.8-max");
    assert.equal(cfgMax.supported, true);
    assert.equal(cfgMax.reasoningMode, "xhigh");

    const cfgPlus = resolveReasoningConfig(providers[0], "qwen3.7-plus");
    assert.equal(cfgPlus.supported, true);
    assert.equal(cfgPlus.toggleable, true);
    assert.deepEqual(cfgPlus.extraBody, { enable_thinking: true });
  });

  it("validates server-side requests and rejects non-reasoning models", () => {
    assert.throws(
      () => validateOfficeReasoningRequest({ providers, providerId: "qwen", modelId: "non-reasoning-pro" }),
      (err) => err.status === 400,
    );
    assert.throws(
      () => validateOfficeReasoningRequest({ providers, providerId: "legacy", modelId: "legacy-pro" }),
      (err) => err.status === 400,
    );
    const ok = validateOfficeReasoningRequest({ providers, providerId: "qwen", modelId: "qwen3.8-max" });
    assert.equal(ok.supported, true);
  });

  it("clears saved non-reasoning model without implicit fallback", () => {
    const sel = pickOfficeModelSelection({
      providers,
      savedProviderId: "qwen",
      savedModelId: "non-reasoning-pro",
    });
    assert.equal(sel.providerId, "qwen");
    assert.equal(sel.modelId, "");
    assert.equal(sel.clearedSavedModel, true);

    const zero = pickOfficeModelSelection({
      providers: [providers[1]],
      savedProviderId: "legacy",
      savedModelId: "legacy-pro",
    });
    assert.equal(zero.availableProviders.length, 0);
    assert.equal(zero.providerId, "");
    assert.equal(zero.modelId, "");
  });
});

describe("Office format switch policy (#149)", () => {
  it("normalizes formats and detects mismatches", () => {
    assert.equal(normalizeOfficeFormat("xlsx"), "excel");
    assert.equal(normalizeOfficeFormat("excel"), "excel");
    assert.equal(isFormatMismatch("pdf", "docx"), true);
    assert.equal(isFormatMismatch("excel", "xlsx"), false);
    assert.equal(isFormatMismatch("", "docx"), false);
  });

  it("plans format transitions for DOCX -> XLSX -> PPTX -> PDF -> DOCX", () => {
    const docs = [
      { id: "d1", format: "docx" },
      { id: "d2", format: "excel" },
    ];
    assert.deepEqual(planFormatSwitch({ selectedFilter: "excel", activeDoc: docs[0], docs }), {
      action: "open",
      targetDocId: "d2",
      targetFormat: "excel",
    });
    assert.deepEqual(planFormatSwitch({ selectedFilter: "pptx", activeDoc: docs[1], docs }), {
      action: "empty",
      targetFormat: "pptx",
    });
    assert.deepEqual(planFormatSwitch({ selectedFilter: "pdf", activeDoc: docs[1], docs }), {
      action: "empty",
      targetFormat: "pdf",
    });
    assert.deepEqual(planFormatSwitch({ selectedFilter: "docx", activeDoc: null, docs }), {
      action: "open",
      targetDocId: "d1",
      targetFormat: "docx",
    });
    assert.equal(getFormatAiDefault("xlsx"), "excel");
  });
});
