import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("workspace history navigation is state-driven and non-mutating on popstate", async () => {
  const source = await readFile(new URL("../src/surface-navigation.mjs", import.meta.url), "utf8");
  assert.match(source, /history\.pushState\(/, "surface changes create browser history entries");
  assert.match(source, /window\.addEventListener\("popstate", onPopState\)/, "back/forward are handled");
  assert.match(source, /new URLSearchParams\(location\.search\)\.get\("surface"\)/, "the restored surface comes from the URL");
  assert.match(source, /url\.searchParams\.delete\("workspaceTab"\)/, "provider/Home surfaces do not keep a stale workspace tab");
  assert.match(source, /history\.replaceState\(stateWithSurface/, "surface state is normalized in the current history entry");

  const popstateBlock = source.match(/function onPopState\(\) \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.ok(popstateBlock, "popstate listener exists");
  assert.match(popstateBlock, /onSurface\(surface\)/);
  assert.doesNotMatch(popstateBlock, /fetch\(|sendBeacon|XMLHttpRequest/, "history traversal must not mutate server state");
});

test("workspace back/forward browser coverage exists for destination state restoration", async () => {
  const e2e = await readFile(new URL("../e2e/unified-workspace-tabs.test.mjs", import.meta.url), "utf8");
  for (const required of ["goBack", "goForward", '["tools", "review", "tasks", "chat"]', '["tasks", "review", "tools", "chat"]', 'searchParams.get("workspaceTab")']) {
    assert.ok(e2e.includes(required), required);
  }
  assert.match(e2e, /must not authorize, apply, start, or otherwise mutate/, "the browser test explicitly watches for mutating requests during traversal");
});
