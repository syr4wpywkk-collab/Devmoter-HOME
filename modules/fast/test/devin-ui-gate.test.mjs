import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { build } from "esbuild";
import {
  DEVIN_UI_ENABLED,
  DEEPSEEK_UI_ENABLED,
  VISIBLE_CHAT_BACKENDS,
  isVisibleChatBackend,
  isHiddenDevinTarget,
  isHiddenDeepseekTarget,
  normalizeVisibleBackend,
  normalizeVisibleSurface
} from "../src/feature-flags.mjs";
import { initialMainSurface, isMainSurface } from "../src/surface-navigation.mjs";

const ROOT = new URL("../", import.meta.url);

async function bundleEntry(relPath, disableDevin = false) {
  const flagsPath = fileURLToPath(new URL("./src/feature-flags.mjs", ROOT));
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relPath, ROOT))],
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
    outdir: "dist-test",
    loader: { ".css": "empty" },
    logLevel: "silent",
    plugins: disableDevin ? [{
      name: "hide-devin-ui-for-rollback-test",
      setup(api) {
        api.onLoad({ filter: /.*/ }, async args => {
          if (args.path !== flagsPath) return undefined;
          const raw = await readFile(args.path, "utf8");
          assert.match(raw, /export const DEVIN_UI_ENABLED = true;/);
          return { contents: raw.replace(
            "export const DEVIN_UI_ENABLED = true;",
            "export const DEVIN_UI_ENABLED = false;"
          ), loader: "js" };
        });
      }
    }] : []
  });
  const js = result.outputFiles.find(file => file.path.endsWith(".js")).text;
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}

test("Devin is restored while DeepSeek remains hidden in shared backend choices", () => {
  assert.equal(DEVIN_UI_ENABLED, true);
  assert.equal(DEEPSEEK_UI_ENABLED, false);
  assert.deepEqual([...VISIBLE_CHAT_BACKENDS], ["codex", "opencode", "api", "devin"]);
  for (const backend of ["deepseek"]) {
    assert.equal(isVisibleChatBackend(backend), false);
    assert.equal(normalizeVisibleBackend(backend), "opencode");
    assert.equal(normalizeVisibleSurface(backend), "opencode");
    assert.equal(isMainSurface(backend), false);
    assert.equal(initialMainSurface("?surface=" + backend), "opencode");
    assert.equal(initialMainSurface("?backend=" + backend), "opencode");
    assert.equal(initialMainSurface("?session=old", { savedBackend: backend }), "opencode");
  }
  assert.equal(isHiddenDevinTarget("devin"), false);
  assert.equal(isVisibleChatBackend("devin"), true);
  assert.equal(normalizeVisibleBackend("devin"), "devin");
  assert.equal(normalizeVisibleSurface("devin"), "devin");
  assert.equal(isMainSurface("devin"), true);
  assert.equal(initialMainSurface("?surface=devin"), "devin");
  assert.equal(initialMainSurface("?backend=devin"), "devin");
  assert.equal(initialMainSurface("?session=old", { savedBackend: "devin" }), "devin");
  assert.equal(isHiddenDeepseekTarget("deepseek"), true);
  assert.equal(normalizeVisibleSurface("home"), "home");
  assert.equal(normalizeVisibleSurface("integrations"), "integrations");
});

test("backend source remains intact, and the rollback flag still hides Devin", async () => {
  const [main, flags, source, disabledNavigation] = await Promise.all([
    readFile(new URL("./src/main.ts", ROOT), "utf8"),
    readFile(new URL("./src/feature-flags.mjs", ROOT), "utf8"),
    readFile(new URL("./src/unified-workspace-nav.ts", ROOT), "utf8"),
    bundleEntry("./src/surface-navigation.mjs", true)
  ]);
  assert.match(flags, /Restored on 2026-12-01/);
  assert.match(main, /mountDevinChat/);
  assert.match(main, /shouldPreserveHiddenBackendPreference\(localStorage\.getItem\("opencode-pocket-backend"\), resolved\)/);
  assert.match(main, /devinView.classList.toggle\("hidden", !DEVIN_UI_ENABLED/);
  assert.match(source, /DEVIN_UI_ENABLED \? '<option value="devin">Devin<\/option>'/);
  assert.equal(disabledNavigation.isMainSurface("devin"), false);
  assert.equal(disabledNavigation.initialMainSurface("?surface=devin"), "opencode");
  assert.equal(disabledNavigation.initialMainSurface("?backend=devin"), "opencode");
  assert.equal(disabledNavigation.isMainSurface("deepseek"), false);
});

test("re-enabled Devin appears in unified and legacy backend selectors", async () => {
  const [navModule, shellModule] = await Promise.all([
    bundleEntry("./src/unified-workspace-nav.ts"),
    bundleEntry("./src/app-shell.ts")
  ]);
  const dom = new JSDOM("<!doctype html><div id='app'></div>", { url: "https://devmoter.test/?unifiedUI=0" });
  const prior = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    CustomEvent: globalThis.CustomEvent
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    CustomEvent: dom.window.CustomEvent
  });
  try {
    const nav = navModule.mountTaskFirstWorkspace({
      initialSurface: "devin", initialBackend: "devin", switchBackend() {},
      openHome() {}, openTasks() {}, openReview() {}, openTools() {}, openTerminal() {}
    });
    const selector = dom.window.document.querySelector("[data-workspace-backend]");
    assert.ok(selector.querySelector('option[value="devin"]'));
    assert.equal(selector.querySelector('option[value="deepseek"]'), null);
    nav.destroy();

    shellModule.mountUnifiedFeatureShell({
      initialSurface: "devin", initialBackend: "devin", switchBackend() {}, openHome() {}
    });
    const fallback = dom.window.document.querySelector("[data-fallback-backend]");
    assert.ok(fallback.querySelector('option[value="devin"]'));
    assert.equal(fallback.querySelector('option[value="deepseek"]'), null);
  } finally {
    Object.assign(globalThis, prior);
    dom.window.close();
  }
});
