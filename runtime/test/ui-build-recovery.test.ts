import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const script = readFileSync(new URL("../../scripts/setup-modules.sh", import.meta.url), "utf8");

test("UI build cache requires entrypoint and mounted marker", () => {
  const root = mkdtempSync(path.join(tmpdir(), "devmoter-ui-build-"));
  try {
    const output = path.join(root, "module/dist-home");
    mkdirSync(output, { recursive: true });
    writeFileSync(path.join(output, ".devmoter-source-fingerprint"), "cached");
    const helper = script.slice(script.indexOf("build_ui() {"), script.indexOf("secret() {"));
    const run = () => spawnSync("bash", ["-c", 'set -eu\nREPO="$1"\n' + helper + '\nbuild() { if [ -f "$REPO/$2" ]; then return 0; fi; echo rebuilt; touch "$REPO/$1/dist-home/index.html"; echo html > "$REPO/$1/dist-home/index.html"; echo marker > "$REPO/$1/dist-home/build.json"; touch "$REPO/$2"; }\nbuild_ui module dist-home true', "test", root], { encoding: "utf8" });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /rebuilt/);
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout, "");
    rmSync(path.join(output, "build.json"));
    const third = run();
    assert.equal(third.status, 0, third.stderr);
    assert.match(third.stdout, /rebuilt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("setup uses explicit FAST opt-in and checks Wrapper output", () => {
  assert.match(script, /setting DEVMOTER_HOME_FAST_UI_EXPERIMENTAL 0/);
  assert.match(script, /build_ui modules\/fast dist-home npm run build:home/);
  assert.match(script, /build_ui apps\/wrapper dist npm run build/);
});
