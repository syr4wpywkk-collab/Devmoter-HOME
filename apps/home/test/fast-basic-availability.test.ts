import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fastBasicAvailability } from "../server/fast-ui-static.ts";
import { fastBasicLaunchState } from "../src/features/integration/fast-basic-availability.ts";
import type { ModuleStatusReport } from "@devmoter/contracts";

test("FAST Basic reports disabled, configuration mismatch and missing bundle without enabling it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "fast-basic-availability-"));
  const origin = "https://pc.example.ts.net";
  const env = { DEVMOTER_HOME_FAST_UI_EXPERIMENTAL: "1", DEVMOTER_HOME_FAST_UI_ORIGIN: origin, DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:8787", DEVMOTER_HOME_AUTH: "required" };
  const allowed = new Set(["pc.example.ts.net"]);
  try {
    assert.deepEqual(await fastBasicAvailability(root, {}), { state: "disabled" });
    assert.deepEqual(await fastBasicAvailability(root, env), { state: "configuration-required" });
    assert.deepEqual(await fastBasicAvailability(root, env, allowed), { state: "bundle-missing" });
    assert.deepEqual(await fastBasicAvailability(root, { ...env, DEVMOTER_HOME_FAST_FULL_URL: "https://fast.example.net" }, allowed), { state: "configuration-required" });
    const dir = path.join(root, "modules/fast/dist-home");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "build.json"), JSON.stringify({ mount: "/apps/fast/", experimental: true }));
    await writeFile(path.join(dir, "index.html"), "<html></html>");
    const status = await fastBasicAvailability(root, env, allowed);
    assert.deepEqual(status, { state: "configured", origin });
    const report: ModuleStatusReport = { id: "fast", state: "running", reason: "healthy", version: null, openUrl: null, checkedAt: "", fastBasic: status };
    assert.equal(fastBasicLaunchState(report, origin, "connected"), "ready");
    assert.equal(fastBasicLaunchState(report, "http://localhost:8788", "connected"), "wrong-origin");
    assert.equal(fastBasicLaunchState(report, origin, "disconnected"), "unavailable");
    assert.equal(fastBasicLaunchState({ ...report, state: "stopped" }, origin, "connected"), "unavailable");
    assert.equal(fastBasicLaunchState({ ...report, reason: "health-slow" }, origin, "connected"), "unavailable");
  } finally { await rm(root, { recursive: true, force: true }); }
});
