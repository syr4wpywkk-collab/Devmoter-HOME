import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MANAGED_SERVICES } from "../src/model.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("all managed systemd units restart after unexpected exits and are wanted by the user boot target", () => {
  for (const service of MANAGED_SERVICES) {
    const unit = readFileSync(path.join(repoRoot, "systemd", `${service.unit}.in`), "utf8");
    assert.match(unit, /^Restart=always$/m, service.unit);
    assert.match(unit, /^WantedBy=default\.target$/m, service.unit);
    assert.match(unit, /^RestartSec=[1-9][0-9]*$/m, service.unit);
  }
});

test("the legacy standalone FAST unit follows the same restart contract", () => {
  const unit = readFileSync(path.join(repoRoot, "modules/fast/systemd/devmoter-fast.service.in"), "utf8");
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test("installer persists boot startup only through the opt-out-aware linger path", () => {
  const installer = readFileSync(path.join(repoRoot, "scripts", "install-systemd-user.sh"), "utf8");
  assert.match(installer, /DEVMOTER_BOOT_AUTOSTART/);
  assert.match(installer, /loginctl enable-linger/);
  assert.match(installer, /loginctl show-user/);
  assert.equal(installer.match(/^\s*ensure_boot_persistence$/gm)?.length, 2);
  const updater = readFileSync(path.join(repoRoot, "scripts", "devmoter-up.sh"), "utf8");
  assert.doesNotMatch(updater, /loginctl enable-linger/, "boot persistence must have one host mutation point, not a hidden updater duplicate");
});
