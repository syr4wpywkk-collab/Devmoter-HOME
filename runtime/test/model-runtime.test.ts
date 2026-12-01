import test from "node:test";
import assert from "node:assert/strict";
import { catalogModules, dependencyOrder } from "@devmoter/module-registry";
import { loadRuntimeConfig } from "../src/config.ts";
import { enabledServices, orderForAction, selectServices, serviceById, START_ORDER } from "../src/model.ts";
import { classifyService, formatBytes } from "../src/runtime.ts";
import { parseLingerOutput, parseSystemctlShow, unitAutoStartEnabled, userLingerState } from "../src/systemd.ts";

const config = loadRuntimeConfig({ envFile: "/missing", processEnv: {}, exists: () => false, readFile: () => "" });

test("runtime start order matches the shared dependency graph with Hermes inserted before Agent", () => {
  const shared = dependencyOrder(catalogModules).filter((id) => ["security-agent", "base", "fast", "devagent", "wrapper"].includes(id));
  const runtime = START_ORDER.filter((id) => id !== "hermes" && id !== "home");
  assert.deepEqual(runtime, shared);
  assert.ok(START_ORDER.indexOf("hermes") < START_ORDER.indexOf("devagent"));
  assert.equal(START_ORDER.at(-1), "home");
});

test("selection expands agent and stop uses reverse dependency order", () => {
  const selection = selectServices(["agent", "fast"], config);
  assert.deepEqual(selection.services.map((service) => service.id), ["fast", "hermes", "devagent"]);
  assert.deepEqual(orderForAction(selection.services, "stop").map((service) => service.id), ["devagent", "hermes", "fast"]);
  assert.deepEqual(selectServices(["modules"], config).services.map((service) => service.id), ["base", "fast", "hermes", "devagent", "wrapper"]);
  assert.deepEqual(selectServices(["wrapper"], config).services.map((service) => service.id), ["wrapper"]);
  assert.equal(enabledServices(config).at(-1)?.id, "home");
});

test("systemd failure and inactive nonzero exits are abnormal; clean stops are only stopped", () => {
  const service = serviceById("home");
  assert.ok(service);
  const failed = parseSystemctlShow(`Id=devmoter-home.service\nLoadState=loaded\nActiveState=failed\nSubState=failed\nUnitFileState=enabled\nResult=exit-code\nExecMainPID=0\nExecMainStatus=2\nNRestarts=3\n`, service.unit);
  assert.deepEqual(classifyService(service, failed, null), { condition: "failed", abnormal: true, detail: "systemd failure (result=exit-code, exit=2)" });
  const inactive = { ...failed, activeState: "inactive", subState: "dead" };
  assert.equal(classifyService(service, inactive, null).abnormal, true);
  const clean = { ...inactive, result: "success", execMainStatus: 0 };
  assert.equal(classifyService(service, clean, null).condition, "stopped");
});

test("active process whose health endpoint fails is unhealthy", () => {
  const service = serviceById("fast");
  assert.ok(service);
  const active = parseSystemctlShow(`Id=${service.unit}\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nResult=success\nExecMainPID=12\nExecMainStatus=0\n`, service.unit);
  const classified = classifyService(service, active, { state: "timeout" });
  assert.equal(classified.condition, "unhealthy");
  assert.equal(classified.abnormal, true);
});

test("resource output uses the correct binary units", () => {
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1024), "1.0 KiB");
  assert.equal(formatBytes(1048576), "1.0 MiB");
  assert.equal(formatBytes(1073741824), "1.0 GiB");
  assert.equal(formatBytes(1099511627776), "1.0 TiB");
});

test("boot persistence helpers recognize enabled units and lingering", () => {
  assert.equal(unitAutoStartEnabled("enabled"), true);
  assert.equal(unitAutoStartEnabled("enabled-runtime"), false);
  assert.equal(unitAutoStartEnabled("disabled"), false);
  assert.equal(parseLingerOutput("yes\n"), "enabled");
  assert.equal(parseLingerOutput("Linger=no\n"), "disabled");
  assert.equal(parseLingerOutput("unexpected\n"), "unknown");
});

test("linger probing does not execute loginctl for an empty user and treats command failure as unknown", () => {
  let calls = 0;
  const missing = userLingerState("", () => {
    calls += 1;
    return { status: 0, stdout: "yes\n", stderr: "" };
  });
  assert.equal(missing, "unknown");
  assert.equal(calls, 0);
  const failed = userLingerState("devmoter", () => ({ status: 1, stdout: "", stderr: "missing" }));
  assert.equal(failed, "unknown");
});
