import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { computeKeyboardInset, isTextField, startViewportSync, viewportMetrics } from "../src/visual-viewport.mjs";

test("visual viewport metrics expose the iOS keyboard inset without guessing", () => {
  assert.equal(computeKeyboardInset({ layoutHeight: 800, viewportHeight: 520, offsetTop: 20 }), 260);
  assert.equal(computeKeyboardInset({ layoutHeight: 800, viewportHeight: 800, offsetTop: 0 }), 0);
  assert.equal(computeKeyboardInset({ layoutHeight: 800, viewportHeight: 900, offsetTop: 0 }), 0);
  assert.equal(computeKeyboardInset({ layoutHeight: 0, viewportHeight: 520 }), 0);
  assert.deepEqual(viewportMetrics({ innerHeight: 800, visualViewport: { height: 520, offsetTop: 20 } }), {
    height: 520,
    offsetTop: 20,
    keyboardInset: 260
  });
});

test("startViewportSync publishes visual viewport CSS variables and tracks resize", t => {
  const dom = new JSDOM("<!doctype html><input id=field>", { url: "https://devmoter.example/" });
  const { window } = dom;
  t.after(() => window.close());
  const listeners = new Map();
  const visualViewport = {
    height: 768,
    offsetTop: 0,
    addEventListener(name, listener) { listeners.set(name, listener); },
    removeEventListener(name) { listeners.delete(name); }
  };
  Object.defineProperty(window, "visualViewport", { value: visualViewport, configurable: true });

  const stop = startViewportSync(window);
  t.after(stop);
  assert.equal(window.document.documentElement.style.getPropertyValue("--dm-viewport-height"), "768px");
  visualViewport.height = 500;
  visualViewport.offsetTop = 18;
  listeners.get("resize")();
  assert.equal(window.document.documentElement.style.getPropertyValue("--dm-viewport-height"), "500px");
  assert.equal(window.document.documentElement.style.getPropertyValue("--dm-viewport-offset-top"), "18px");
  assert.equal(window.document.documentElement.style.getPropertyValue("--dm-keyboard-inset"), "250px");
  assert.equal(isTextField(window.document.querySelector("input")), true);
});

test("chat and Settings fixed layers are bound to the visual viewport and safe area", async () => {
  const [main, apiCss, legacyChatCss, settingsCss] = await Promise.all([
    readFile(new URL("../src/main.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/api-chat-surface.css", import.meta.url), "utf8"),
    readFile(new URL("../src/styles/chat-extras.css", import.meta.url), "utf8"),
    readFile(new URL("../src/settings.css", import.meta.url), "utf8")
  ]);

  assert.ok(main.includes("startViewportSync(window)"), "the shared listener is installed once at startup");
  assert.match(apiCss, /\.api-app\s*\{[^}]*height: var\(--dm-viewport-height, 100dvh\)/s);
  assert.match(apiCss, /\.api-app\s*\{[^}]*inset: var\(--dm-viewport-offset-top, 0px\) 0 auto 0/s);
  assert.match(apiCss, /\.api-app \.api-transcript\s*\{[^}]*scroll-padding-bottom: calc\(var\(--api-composer-height, 250px\) \+ 24px\)/s);
  assert.match(legacyChatCss, /\.api-composer-wrap\s*\{[^}]*left: 0;[^}]*right: 0;[^}]*bottom: var\(--dm-keyboard-inset, 0px\);/s);
  assert.match(settingsCss, /\.devmoter-settings-modal\s*\{[^}]*inset: var\(--dm-viewport-offset-top, 0px\) 0 auto 0/s);
  assert.match(settingsCss, /\.devmoter-settings-modal\s*\{[^}]*height: var\(--dm-viewport-height, 100%\)/s);
});
