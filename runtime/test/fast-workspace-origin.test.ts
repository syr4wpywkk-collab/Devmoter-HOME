import { test } from "node:test";
import assert from "node:assert/strict";
import { selectFastWorkspaceOrigin } from "../src/fast-workspace-origin.ts";

const base = { fullUrl: "", basicEnabled: "0", basicOrigin: "", homeHosts: "home.example.net", homeAuth: "required", securityEnabled: true, owner: "devmoter" };

test("no opt-in leaves the standalone origin unchanged", () => {
  assert.equal(selectFastWorkspaceOrigin({ ...base, homeAuth: "off", securityEnabled: false }), "");
});
test("basic workspace propagates the existing HTTPS origin", () => {
  assert.equal(selectFastWorkspaceOrigin({ ...base, basicEnabled: "1", basicOrigin: "https://home.example.net/" }), "https://home.example.net");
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
