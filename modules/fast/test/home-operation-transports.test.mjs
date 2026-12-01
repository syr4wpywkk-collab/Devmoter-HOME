import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fastAppPath, fastWebSocketUrl } from "../src/home-mount-paths.mjs";
const src = name => readFileSync(new URL("../src/" + name, import.meta.url), "utf8");
test("mounted HTTP and socket paths preserve actual operation identity and query", () => {
  const mounted = "/apps/fast/";
  for (const p of ["/api/codex/rpc", "/api/opencode/session", "/api/office/documents", "/api/projects", "/api/safety/permissions", "/api/workspace-control/events?sessionId=x&after=42"]) {
    assert.equal(fastAppPath(p, mounted), "/api/home/v1/workspaces/fast-ui/" + p.slice(5));
    assert.equal(fastAppPath(p, "/"), p);
  }
  const socket = "/api/terminal/sessions/terminal-1/socket?after=42";
  assert.equal(fastWebSocketUrl(socket, { origin: "https://host.example", pathname: mounted }), "wss://host.example/api/home/v1/workspaces/fast-ui/" + socket.slice(5));
});
test("event and terminal transport entry points use the explicit mount helper", () => {
  for (const [file, endpoint] of [["codex.ts", "/api/codex/events"], ["opencode.ts", "/api/opencode/event"], ["devin-chat.ts", "/api/devin/events"], ["host-agent-runtime.ts", "/api/agent-runs/events"]]) {
    assert.ok(src(file).includes('new EventSource(fastAppPath("' + endpoint + '"))'), file);
  }
  assert.ok(src("control-center.ts").includes('fastWebSocketUrl('));
  assert.ok(src("remote-browser.ts").includes('fastWebSocketUrl('));
});
