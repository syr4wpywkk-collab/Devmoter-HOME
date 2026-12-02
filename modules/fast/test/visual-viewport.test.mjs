import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  computeKeyboardInset,
  isTextField,
  startViewportSync,
  viewportMetrics
} from "../src/visual-viewport.mjs";

test("keyboard inset and viewport metrics are clamped and derived from the visual viewport", () => {
  assert.equal(computeKeyboardInset({ layoutHeight: 844, viewportHeight: 420, offsetTop: 0 }), 424);
  assert.equal(computeKeyboardInset({ layoutHeight: 844, viewportHeight: 420, offsetTop: 24 }), 400);
  assert.equal(computeKeyboardInset({ layoutHeight: 844, viewportHeight: 700, offsetTop: 144 }), 0);
  assert.equal(computeKeyboardInset({ layoutHeight: 844, viewportHeight: 900, offsetTop: 0 }), 0);
  assert.equal(computeKeyboardInset({ layoutHeight: 0, viewportHeight: 420 }), 0);
  assert.equal(computeKeyboardInset({ layoutHeight: Number.NaN, viewportHeight: 420 }), 0);

  assert.deepEqual(viewportMetrics({
    innerHeight: 844.9,
    visualViewport: { height: 420.8, offsetTop: 23.6 }
  }), { height: 420, offsetTop: 24, keyboardInset: 400 });
  assert.deepEqual(viewportMetrics({ innerHeight: 844 }), { height: 844, offsetTop: 0, keyboardInset: 0 });
  assert.equal(viewportMetrics({ innerHeight: 844, visualViewport: { height: 0, offsetTop: 0 } }), null);
});

function harness(t) {
  const dom = new JSDOM("<!doctype html><html><body><textarea id='field'></textarea><button id='button'>x</button></body></html>", {
    url: "https://devmoter.example/"
  });
  const { window } = dom;
  const listeners = new Map();
  const visualViewport = {
    height: 800,
    offsetTop: 0,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(type) {
      for (const listener of [...(listeners.get(type) || [])]) listener({ type });
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    }
  };
  Object.defineProperty(window, "visualViewport", { configurable: true, value: visualViewport });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
  window.requestAnimationFrame = callback => { callback(0); return 1; };
  window.matchMedia = () => ({ matches: false });
  t.after(() => window.close());
  return { window, visualViewport };
}

test("shared visualViewport sync publishes keyboard geometry and removes its listeners", t => {
  const { window, visualViewport } = harness(t);
  const stop = startViewportSync(window);
  t.after(stop);
  const style = window.document.documentElement.style;

  assert.equal(style.getPropertyValue("--dm-viewport-height"), "800px");
  assert.equal(visualViewport.listenerCount("resize"), 1);
  assert.equal(visualViewport.listenerCount("scroll"), 1);

  visualViewport.height = 420;
  visualViewport.offsetTop = 24;
  visualViewport.emit("resize");
  assert.equal(style.getPropertyValue("--dm-viewport-height"), "420px");
  assert.equal(style.getPropertyValue("--dm-viewport-offset-top"), "24px");
  assert.equal(style.getPropertyValue("--dm-keyboard-inset"), "400px");

  visualViewport.height = 800;
  visualViewport.offsetTop = 0;
  visualViewport.emit("resize");
  assert.equal(style.getPropertyValue("--dm-viewport-height"), "800px", "keyboard close restores the visible height");
  assert.equal(style.getPropertyValue("--dm-viewport-offset-top"), "0px");
  // The viewport returns to 800px, not the 844px layout height: the 44px
  // gap is Safari chrome hidden below the visual viewport, so the inset
  // stays 44px even with the keyboard closed (baseline formula:
  // layoutHeight - viewportHeight - offsetTop).
  assert.equal(style.getPropertyValue("--dm-keyboard-inset"), "44px");

  stop();
  assert.equal(visualViewport.listenerCount("resize"), 0);
  assert.equal(visualViewport.listenerCount("scroll"), 0);
  visualViewport.height = 420;
  visualViewport.offsetTop = 24;
  visualViewport.emit("resize");
  assert.equal(style.getPropertyValue("--dm-viewport-height"), "800px", "stopped sync must not keep writing geometry");
});

test("keyboard resize correction is immediate while the first focus reveal remains motion-aware", t => {
  const { window, visualViewport } = harness(t);
  const stop = startViewportSync(window);
  t.after(stop);
  const field = window.document.querySelector("#field");
  const button = window.document.querySelector("#button");
  const calls = [];
  field.scrollIntoView = options => calls.push(options);

  assert.equal(isTextField(field), true);
  assert.equal(isTextField(button), false);
  field.focus();
  assert.equal(calls.at(-1)?.behavior, "smooth");

  visualViewport.height = 430;
  visualViewport.emit("resize");
  assert.equal(calls.at(-1)?.behavior, "auto", "viewport correction must not restart a smooth animation while the keyboard moves");
});

test("the first focus reveal honors reduced-motion preference", t => {
  const { window } = harness(t);
  const stop = startViewportSync(window);
  t.after(stop);
  const field = window.document.querySelector("#field");
  const calls = [];
  field.scrollIntoView = options => calls.push(options);
  window.matchMedia = () => ({ matches: true });

  field.focus();
  assert.equal(calls.at(-1)?.behavior, "auto");
});
