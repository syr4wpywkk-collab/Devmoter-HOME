import { test } from "node:test";
import assert from "node:assert/strict";
import { nativeFastLink, localModuleLink, moduleLocalWorkspaceLink, moduleWorkspaceHref, routeFromHistory, routeFromLink, ROUTE_STATE_KEY } from "../src/hooks/route.ts";

test("same-address history state restores the selected screen", () => {
  assert.equal(routeFromHistory("", { [ROUTE_STATE_KEY]: "development" }), "development");
  assert.equal(routeFromHistory("", { [ROUTE_STATE_KEY]: "database" }), "database");
  assert.equal(routeFromHistory("", null), "home");
  assert.equal(routeFromHistory("", { [ROUTE_STATE_KEY]: "invalid" }), "home");
  assert.equal(routeFromHistory("#/agent", { [ROUTE_STATE_KEY]: "development" }), "agent");
});

test("only known internal route anchors are intercepted", () => {
  assert.equal(routeFromLink("#/development"), "development");
  assert.equal(routeFromLink("#/security"), "security");
  assert.equal(routeFromLink("#dm-main"), null);
  assert.equal(routeFromLink("https://other.example/#/development"), null);
  assert.equal(routeFromLink("#/unknown"), null);
});

test("remote browsers cannot be sent to their own loopback", () => {
  const fast = "http://127.0.0.1:8787/";
  assert.equal(localModuleLink(fast, "pc.tailnet.ts.net"), null);
  assert.equal(localModuleLink(fast, "100.64.0.1"), null);
  assert.equal(localModuleLink(fast, "127.0.0.1"), fast);
  assert.equal(localModuleLink(fast, "localhost"), fast);
  assert.equal(localModuleLink(fast, "[::1]"), fast);
  assert.equal(localModuleLink("https://evil.example/", "localhost"), null);
  assert.equal(localModuleLink("javascript:alert(1)", "localhost"), null);
  assert.equal(localModuleLink("http://user:pass@127.0.0.1:8787/", "localhost"), null);
  assert.equal(localModuleLink("http://127.0.0.1.evil.example/", "localhost"), null);
  assert.equal(localModuleLink(null, "localhost"), null);
});

test("module switcher uses only known workspace mounts and internal management routes", () => {
  assert.equal(moduleWorkspaceHref("fast", "development"), "/apps/fast/");
  assert.equal(moduleWorkspaceHref("devagent", "agent"), "/apps/agent/");
  assert.equal(moduleWorkspaceHref("wrapper", "projects"), "/apps/wrapper/");
  assert.equal(moduleWorkspaceHref("base", "database"), "#/database");
  assert.equal(moduleWorkspaceHref("office", "office"), "#/office");
  assert.equal(moduleWorkspaceHref("math-engine", "mathematics"), "#/mathematics");
  assert.equal(moduleWorkspaceHref("security-agent", "security"), "#/security");
  assert.equal(moduleWorkspaceHref("https://evil.example", "home"), "#/home");
  assert.equal(routeFromLink(moduleWorkspaceHref("wrapper", "projects")), null);
});

test("API-only services never link to their HTTP ports, even with stale reported URLs", () => {
  assert.equal(moduleLocalWorkspaceLink("base", "http://127.0.0.1:8796/", "localhost"), null);
  assert.equal(moduleLocalWorkspaceLink("security-agent", "http://127.0.0.1:8795/", "localhost"), null);
  assert.equal(moduleLocalWorkspaceLink("fast", "http://127.0.0.1:8787/", "localhost"), "http://127.0.0.1:8787/");
});


test("Agent and Wrapper primary mounts are internal while host maintenance links stay local", () => {
  for (const [id, nav, port] of [["devagent", "agent", 8650], ["wrapper", "projects", 8791]] as const) {
    const hostUrl = "http://127.0.0.1:" + port + "/";
    assert.equal(moduleWorkspaceHref(id, nav), id === "devagent" ? "/apps/agent/" : "/apps/wrapper/");
    assert.equal(moduleLocalWorkspaceLink(id, hostUrl, "pc.tailnet.ts.net"), null);
    assert.equal(moduleLocalWorkspaceLink(id, hostUrl, "localhost"), hostUrl);
  }
});

test("full FAST link uses explicit remote HTTPS or local host only, never the basic mount", () => {
  const report = { state: "running", openUrl: "http://127.0.0.1:8787/" };
  assert.equal(nativeFastLink(report, "localhost"), report.openUrl);
  assert.equal(nativeFastLink(report, "home.example.net"), null);
  assert.equal(nativeFastLink({ ...report, nativeWorkspaceUrl: "https://fast.example.net/" }, "home.example.net"), "https://fast.example.net/");
  assert.equal(nativeFastLink({ ...report, nativeWorkspaceUrl: "https://home.example.net/" }, "home.example.net"), null);
});
