import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const css = await readFile(new URL("../src/styles/app.css", import.meta.url), "utf8");
const mobile = css.slice(css.indexOf("@media (max-width: 760px)"));

test("mobile tab bar labels stay on one line (#466)", () => {
  assert.match(mobile, /\.dm-tabbar a span, \.dm-tabbar button span \{[^}]*white-space: nowrap/);
  assert.match(mobile, /\.dm-tabbar a, \.dm-tabbar button \{[^}]*min-width: 0/);
  assert.match(mobile, /\.dm-tabbar a, \.dm-tabbar button \{[^}]*font-size: 10px/);
});

test("mobile header gives the app-picker title room (#466)", () => {
  assert.match(mobile, /\.dm-security-chip[^{]*\{ display: none; \}/);
  assert.match(mobile, /\.dm-app-picker \{ flex: 1 1 auto; \}/);
  assert.match(mobile, /\.dm-app-picker__title \{ flex: 1; min-width: 0; \}/);
});

test("mobile overview tiles do not crush values (#466)", () => {
  assert.match(mobile, /\.dm-tile__value \{[^}]*overflow-wrap: normal/);
  assert.match(mobile, /\.dm-tile__label \{[^}]*text-overflow: ellipsis/);
});
