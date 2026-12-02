import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { selectFastWorkspaceOrigin } from "../src/fast-workspace-origin.ts";

const base = { fullUrl: "", basicEnabled: "0", basicOrigin: "", homeHosts: "home.example.net", homeAuth: "required", securityEnabled: true, owner: "devmoter" };

test("no opt-in leaves the standalone origin unchanged", () => {
  assert.equal(selectFastWorkspaceOrigin({ ...base, homeAuth: "off", securityEnabled: false }), "");
});
test("basic workspace propagates the existing HTTPS origin", () => {
  assert.equal(selectFastWorkspaceOrigin({ ...base, basicEnabled: "1", basicOrigin: "https://home.example.net/" }), "https://home.example.net");
});
test("basic workspace requires an explicitly allowed HOME hostname", () => {
  for (const homeHosts of ["", "different.example.net", "home.example.net.evil.example"]) {
    assert.throws(() => selectFastWorkspaceOrigin({ ...base, homeHosts, basicEnabled: "1", basicOrigin: "https://home.example.net" }), /allowed HOME hostname/);
  }
  assert.equal(selectFastWorkspaceOrigin({ ...base, homeHosts: "HOME.EXAMPLE.NET.", basicEnabled: "1", basicOrigin: "https://home.example.net" }), "https://home.example.net");
});
test("full FAST uses its own HTTPS hostname", () => {
  assert.equal(selectFastWorkspaceOrigin({ ...base, fullUrl: "https://fast.example.net:8443/" }), "https://fast.example.net:8443");
  for (const fullUrl of ["http://fast.example.net", "https://home.example.net:8443", "https://127.0.0.1", "https://fast.example.net/%0a", "https://fast.example.net:0", "https://user@fast.example.net", "https://fast.example.net/?q=x", "https://fast.example.net\n"]) {
    assert.throws(() => selectFastWorkspaceOrigin({ ...base, fullUrl }));
  }
});
test("full and basic cannot silently conflict; authentication remains required", () => {
  const full = { ...base, fullUrl: "https://fast.example.net" };
  for (const override of [{ basicEnabled: "1" }, { homeAuth: "off" }, { securityEnabled: false }, { owner: "" }, { homeHosts: "" }, { basicOrigin: "https://fast.example.net" }]) {
    assert.throws(() => selectFastWorkspaceOrigin({ ...full, ...override }));
  }
});

test("installer renders only the selected FAST public origin; no network changes", () => {
  const configHome = mkdtempSync(path.join(tmpdir(), "fast-origin-"));
  try {
    const dir = path.join(configHome, "devmoter-home");
    mkdirSync(dir);
    const envFile = path.join(dir, "env");
    const common = [
      "DEVMOTER_HOME_MODULES=fast",
      "DEVMOTER_HOME_AUTH=required",
      "DEVMOTER_SECURITY_AGENT=on",
      "DEVMOTER_HOME_ALLOWED_HOSTS=home.example.net",
      "DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=devmoter",
    ].join("\n") + "\n";
    const run = (settings: string) => {
      writeFileSync(envFile, common + settings);
      return spawnSync("bash", [fileURLToPath(new URL("../../scripts/install-systemd-user.sh", import.meta.url)), "--print"], {
        env: { ...process.env, XDG_CONFIG_HOME: configHome, DEVMOTER_HOME_NODE: process.execPath, DEVMOTER_HOME_FAST_FULL_URL: "", DEVMOTER_HOME_FAST_UI_ORIGIN: "", DEVMOTER_HOME_FAST_UI_EXPERIMENTAL: "0" },
        encoding: "utf8"
      });
    };
    const basic = run("DEVMOTER_HOME_FAST_UI_EXPERIMENTAL=1\nDEVMOTER_HOME_FAST_UI_ORIGIN=https://home.example.net\n");
    assert.equal(basic.status, 0, basic.stderr);
    assert.match(basic.stdout, /Environment=DEVMOTER_PUBLIC_ORIGIN=https:\/\/home\.example\.net\n/);
    const full = run("DEVMOTER_HOME_FAST_FULL_URL=https://fast.example.net\n");
    assert.equal(full.status, 0, full.stderr);
    assert.match(full.stdout, /Environment=DEVMOTER_PUBLIC_ORIGIN=https:\/\/fast\.example\.net\n/);
    assert.match(full.stdout, /Environment=DEVMOTER_HOME_FAST_FULL_URL=https:\/\/fast\.example\.net\n/);
    assert.match(full.stdout, /Environment=POCKET_HOST=127\.0\.0\.1/);
    const rejected = run("DEVMOTER_HOME_FAST_FULL_URL=https://home.example.net:8443\n");
    assert.notEqual(rejected.status, 0);
  } finally {
    rmSync(configHome, { recursive: true, force: true });
  }
});
