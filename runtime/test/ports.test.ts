import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePortAssignments, parseSsListeners, unitFromCgroup } from "../src/ports.ts";
import type { PortAssignment } from "../src/config.ts";

const assignment: PortAssignment = { id: "home", label: "HOME", key: "DEVMOTER_HOME_PORT", port: 8788, unit: "devmoter-home.service" };

test("ss listener parser handles ipv4, ipv6, pids and process names", () => {
  const listeners = parseSsListeners(`LISTEN 0 511 127.0.0.1:8788 0.0.0.0:* users:(("node",pid=123,fd=20))\nLISTEN 0 511 [::1]:8790 :::* users:(("python3",pid=124,fd=3))\n`);
  assert.deepEqual(listeners[0], { port: 8788, address: "127.0.0.1", pid: 123, processName: "node" });
  assert.equal(listeners[1]?.port, 8790);
});

test("managed ownership is accepted and foreign listeners are never treated as removable", () => {
  const listener = { port: 8788, address: "127.0.0.1", pid: 123, processName: "node" };
  const ok = evaluatePortAssignments([assignment], [listener], { resolveUnit: () => "devmoter-home.service" });
  assert.equal(ok.conflicts.length, 0);
  assert.equal(ok.owned[0]?.unit, "devmoter-home.service");
  const foreign = evaluatePortAssignments([assignment], [listener], { resolveUnit: () => "other.service" });
  assert.equal(foreign.conflicts[0]?.severity, "error");
  assert.match(foreign.conflicts[0]?.message ?? "", /refusing to stop or replace unmanaged processes/);
});

test("duplicate configured ports and legacy FAST migration are distinguished", () => {
  const duplicate = evaluatePortAssignments([assignment, { ...assignment, id: "fast", key: "DEVMOTER_FAST_PORT", unit: "devmoter-home-fast.service" }], []);
  assert.match(duplicate.conflicts[0]?.message ?? "", /both use port 8788/);
  const listener = { port: 8788, address: "127.0.0.1", pid: 123, processName: "node" };
  const legacy = evaluatePortAssignments([assignment], [listener], { resolveUnit: () => "devmoter-fast.service", allowLegacyFast: true });
  assert.equal(legacy.conflicts[0]?.severity, "warning");
});

test("cgroup parser extracts user service names", () => {
  assert.equal(unitFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/devmoter-home-fast.service\n"), "devmoter-home-fast.service");
  assert.equal(unitFromCgroup("0::/system.slice/sshd.service\n"), "sshd.service");
});
