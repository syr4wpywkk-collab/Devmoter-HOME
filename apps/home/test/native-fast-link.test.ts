import { test } from "node:test";
import assert from "node:assert/strict";
import { configuredNativeWorkspace } from "../server/module-status.ts";
import { nativeFastLink } from "../src/hooks/route.ts";

test("native FAST is an explicit HTTPS root URL, not a proxy target", () => {
  assert.equal(configuredNativeWorkspace("https://fast.example.net"), "https://fast.example.net/");
  for (const value of [undefined, "http://fast.example.net", "https://127.0.0.1", "https://user:pass@fast.example.net", "https://fast.example.net/api", "https://fast.example.net/?q=x", "https://fast.example.net/#x", "javascript:alert(1)"]) {
    assert.equal(configuredNativeWorkspace(value), undefined);
  }
});

test("prefer existing native local UI or distinct HTTPS hostname; never share cookies by port", () => {
  const report = { state: "running", openUrl: "http://127.0.0.1:8787/", nativeWorkspaceUrl: "https://fast.example.net/" };
  assert.equal(nativeFastLink(report, "localhost"), report.openUrl);
  assert.equal(nativeFastLink(report, "home.example.net"), report.nativeWorkspaceUrl);
  assert.equal(nativeFastLink(report, "fast.example.net"), null);
  assert.equal(nativeFastLink({...report, nativeWorkspaceUrl: "https://home.example.net:8443/"}, "home.example.net"), null);
  assert.equal(nativeFastLink({...report, state: "stopped"}, "home.example.net"), null);
  assert.equal(nativeFastLink({...report, nativeWorkspaceUrl: "javascript:alert(1)"}, "home.example.net"), null);
  assert.equal(nativeFastLink({...report, nativeWorkspaceUrl: undefined}, "home.example.net"), null);
});
