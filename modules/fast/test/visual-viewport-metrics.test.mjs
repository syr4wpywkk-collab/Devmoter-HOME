import test from "node:test";
import assert from "node:assert/strict";
import { computeKeyboardInset, viewportMetrics } from "../src/visual-viewport.mjs";

test("visual viewport metrics preserve the keyboard-visible height and top pan", () => {
  assert.deepEqual(viewportMetrics({
    innerHeight: 844,
    visualViewport: { height: 500, offsetTop: 24 }
  }), {
    height: 500,
    offsetTop: 24,
    keyboardInset: 320
  });
});

test("keyboard inset never becomes negative and falls back to the layout viewport", () => {
  assert.equal(computeKeyboardInset({ layoutHeight: 844, viewportHeight: 800, offsetTop: 80 }), 0);
  assert.equal(computeKeyboardInset({ layoutHeight: 844, viewportHeight: 500, offsetTop: 0 }), 344);
  assert.deepEqual(viewportMetrics({ innerHeight: 844 }), {
    height: 844,
    offsetTop: 0,
    keyboardInset: 0
  });
  assert.equal(viewportMetrics({ innerHeight: 0, visualViewport: { height: 0, offsetTop: 0 } }), null);
});
