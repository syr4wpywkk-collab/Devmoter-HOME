import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBubblewrapCommand, sandboxStatus } from "../server/advanced-features.mjs";

test("sandboxStatus reports unavailable when bwrap fails and fails closed when required", () => {
  const missingSpawn = () => ({ status: 1, error: new Error("ENOENT") });
  const status = sandboxStatus({ env: { DEVMOTER_SANDBOX: "required" }, spawn: missingSpawn });
  assert.equal(status.mode, "required");
  assert.equal(status.available, false);

  const projectPath = mkdtempSync(join(tmpdir(), "dm-iso-"));
  try {
    assert.throws(
      () => buildBubblewrapCommand({
        projectPath,
        command: "node",
        args: ["-v"],
        failClosed: true,
        env: { DEVMOTER_SANDBOX: "required" },
        spawn: missingSpawn
      }),
      /bubblewrap|bwrap|sandbox/i
    );
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test("buildBubblewrapCommand enforces unshare-net and read-only project mount when requested", () => {
  const okSpawn = () => ({ status: 0, stdout: "bubblewrap 0.9.0", stderr: "" });
  const projectPath = mkdtempSync(join(tmpdir(), "dm-iso-ok-"));
  try {
    const plan = buildBubblewrapCommand({
      projectPath,
      command: "node",
      args: ["-e", "console.log(1)"],
      allowNetwork: false,
      projectMount: "read-only",
      failClosed: true,
      env: { DEVMOTER_SANDBOX: "auto" },
      spawn: okSpawn
    });
    assert.equal(plan.sandboxed, true);
    assert.equal(plan.command, "bwrap");
    assert.ok(plan.args.includes("--unshare-net"));
    assert.ok(plan.args.includes("--ro-bind"));
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});
