import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createServer } from "vite";

const vite = await createServer({ server: { middlewareMode: true }, appType: "custom" });
const { openPromptTemplates } = await vite.ssrLoadModule("/src/prompt-templates.ts");
const { setLanguage, DICTIONARIES } = await vite.ssrLoadModule("/src/i18n-core.mjs");
await vite.close();

const original = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Review",
  description: "Original description",
  body: "original body",
  projectId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z"
};
const newer = {
  ...original,
  name: "Review latest",
  description: "Latest description",
  body: "latest body",
  updatedAt: "2026-01-01T00:01:00.000Z"
};

function response(status, payload) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

async function flush(times = 8) {
  for (let index = 0; index < times; index++) await new Promise(resolve => setTimeout(resolve, 0));
}

test("concurrent template saves conflict safely and failed saves keep the editor intact", async () => {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  const prior = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    CustomEvent: globalThis.CustomEvent,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    fetch: globalThis.fetch
  };
  const listRequests = [];
  const patchPayloads = [];
  let latest = newer;
  window.fetch = async (path, init = {}) => {
    const url = String(path);
    const method = String(init.method || "GET").toUpperCase();
    if (url === "/api/projects") return response(200, { projects: [] });
    if (url === "/api/prompt-templates?scope=all") {
      listRequests.push(method);
      return response(200, { templates: [original] });
    }
    if (url === `/api/prompt-templates/${encodeURIComponent(original.id)}` && method === "GET") {
      return response(200, { template: latest });
    }
    if (url === `/api/prompt-templates/${encodeURIComponent(original.id)}` && method === "PATCH") {
      const payload = JSON.parse(init.body);
      patchPayloads.push(payload);
      if (patchPayloads.length === 1) return response(500, { error: "Prompt template operation failed" });
      if (patchPayloads.length === 2) return response(409, { error: "Template changed since editing started" });
      latest = {
        ...newer,
        name: payload.name,
        description: payload.description,
        body: payload.body,
        updatedAt: "2026-01-01T00:02:00.000Z"
      };
      return response(200, { template: latest });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
    CustomEvent: window.CustomEvent,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    fetch: window.fetch
  });
  setLanguage("en");
  try {
    openPromptTemplates();
    await flush();
    const doc = window.document;
    doc.querySelector(".pt-item-actions button:nth-child(2)").click();
    await flush();

    const name = doc.querySelector("#ptName");
    const description = doc.querySelector("#ptDescription");
    const body = doc.querySelector("#ptBody");
    const form = doc.querySelector(".pt-form");
    name.value = "Local edit";
    description.value = "Local description";
    body.value = "local body";
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await flush();

    assert.equal(patchPayloads.length, 1);
    assert.equal(patchPayloads[0].baseUpdatedAt, original.updatedAt);
    assert.equal(doc.querySelector("#ptName").value, "Local edit", "a failed save must not discard the editor contents");
    assert.equal(doc.querySelector("#ptBody").value, "local body");
    assert.equal(doc.querySelector(".pt-form button[type='submit']").disabled, false);
    assert.equal(listRequests.length, 1, "a failed save must not silently reload or replace the list state");

    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await flush();
    assert.equal(patchPayloads.length, 2);
    assert.equal(patchPayloads[1].baseUpdatedAt, original.updatedAt);
    assert.equal(doc.querySelector(".pt-status").textContent, DICTIONARIES.en["promptTemplates.error.conflict"]);
    const loadLatest = [...doc.querySelectorAll(".pt-footer button")]
      .find(item => item.textContent === DICTIONARIES.en["promptTemplates.loadLatest"]);
    assert.ok(loadLatest, "the conflict offers an explicit latest-version reload");
    assert.equal(loadLatest.hidden, false);
    assert.equal(doc.querySelector("#ptBody").value, "local body", "the conflicting edit remains available until explicitly discarded");

    loadLatest.click();
    await flush();
    assert.equal(doc.querySelector("#ptName").value, newer.name);
    assert.equal(doc.querySelector("#ptBody").value, newer.body);
    assert.equal(doc.querySelector(".pt-status").textContent, "", "explicitly loading the latest version clears the resolved conflict");

    const updatedForm = doc.querySelector(".pt-form");
    doc.querySelector("#ptName").value = "Resolved edit";
    doc.querySelector("#ptDescription").value = "Resolved description";
    doc.querySelector("#ptBody").value = "resolved body";
    updatedForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await flush();

    assert.equal(patchPayloads.length, 3);
    assert.equal(patchPayloads[2].baseUpdatedAt, newer.updatedAt, "the retry is based on the explicitly reloaded version");
    assert.equal(doc.querySelector(".pt-form"), null, "a successful save returns to the list");
    assert.match(doc.querySelector(".pt-list").textContent, /Resolved edit/);
    assert.equal(listRequests.length, 1, "the successful PATCH response is authoritative; a refresh failure cannot misreport the save");
    doc.querySelector(".dm-sheet-head-close")?.click();
  } finally {
    Object.assign(globalThis, prior);
    window.close();
  }
});
