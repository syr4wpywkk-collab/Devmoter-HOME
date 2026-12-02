import { test } from "node:test";
import assert from "node:assert/strict";
import { projectFastWorkspace } from "../server/fast-workspace.ts";

test("workspace projects only the approved metadata", () => {
  const data = projectFastWorkspace({ module: "fast", generatedAt: 1000, secret: "never", aiSessions: {
    total: 3, active: 1, byBackend: { codex: { available: true, total: 3, active: 1, secret: "never" } },
    items: [
      { id: "one", backend: "codex", title: "Demo", active: true, updatedAt: 1000, token: "never", path: "/private" },
      { id: "one", backend: "codex", title: "duplicate" },
      { id: "bad", backend: "unknown" }
    ]
  } });
  assert.ok(data);
  assert.equal(data.mode, "read-only");
  assert.equal(data.sessions.length, 1);
  assert.deepEqual(data.sessions[0], { id: "one", backend: "codex", title: "Demo", active: true, updatedAt: "1970-01-01T00:00:01.000Z" });
  assert.equal(data.backends[1]?.available, null);
  assert.equal(data.backends[1]?.total, null);
  assert.doesNotMatch(JSON.stringify(data), /never|\/private|duplicate/);
});

test("workspace does not treat missing upstream reports as an empty workspace", () => {
  assert.equal(projectFastWorkspace(null), null);
  assert.equal(projectFastWorkspace({ module: "base" }), null);
  assert.equal(projectFastWorkspace({ module: "fast", aiSessions: {} }), null);
  const data = projectFastWorkspace({ module: "fast", aiSessions: { items: [], byBackend: {}, total: 0 } });
  assert.ok(data);
  assert.equal(data.total, 0);
  assert.deepEqual(data.sessions, []);
});

test("workspace caps session count and invalid metadata", () => {
  const data = projectFastWorkspace({ module: "fast", aiSessions: {
    total: -1, byBackend: {}, items: Array.from({ length: 100 }, (_, i) => ({ id: String(i), backend: "devin", title: "x".repeat(500), updatedAt: "invalid" }))
  } });
  assert.ok(data);
  assert.equal(data.total, null);
  assert.equal(data.sessions.length, 20);
  assert.equal(data.sessions[0]?.title?.length, 180);
  assert.equal(data.sessions[0]?.updatedAt, null);
});
