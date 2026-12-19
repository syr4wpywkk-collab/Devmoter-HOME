import test from "node:test";
import assert from "node:assert/strict";
import { AGENT_WORKSPACE_PREFIX, agentWorkspaceRoute } from "../server/agent-workspace.ts";

const url = (suffix: string) => new URL(AGENT_WORKSPACE_PREFIX + suffix, "https://pc.example.ts.net");

test("Agent mount allows local resource management routes (#390-#393)", () => {
  for (const id of ["projects", "memories", "mcp", "agents"]) {
    assert.deepEqual(agentWorkspaceRoute("GET", url("/" + id)), { path: "/api/" + id, stream: false });
    assert.equal(agentWorkspaceRoute("POST", url("/" + id))?.path, "/api/" + id);
    assert.equal(agentWorkspaceRoute("PATCH", url("/" + id + "/item-1"))?.path, "/api/" + id + "/item-1");
    assert.equal(agentWorkspaceRoute("DELETE", url("/" + id + "/item-1"))?.path, "/api/" + id + "/item-1");
    assert.equal(agentWorkspaceRoute("POST", url("/" + id + "/item-1")), null);
  }
  assert.equal(agentWorkspaceRoute("GET", url("/mcp?url=https://example.com")), null);
});
