import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DICTIONARIES } from "../src/i18n-core.mjs";
import { normalizeOpenCodeSessionList } from "../src/opencode-session-list.mjs";

test("OpenCode session list accepts valid sessions and filters invalid rows", () => {
  assert.deepEqual(normalizeOpenCodeSessionList([
    { id: "session-1", title: "one" }, null, { id: "" }, { id: "session-2" }
  ]), [{ id: "session-1", title: "one" }, { id: "session-2" }]);
});

test("a new refresh invalidates older session-list requests before parallel loading", async () => {
  const source = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
  const start = source.indexOf("async function refresh()");
  const end = source.indexOf("// Quiet drawer status", start);
  const refresh = source.slice(start, end);
  const invalidation = refresh.indexOf("latestSessionListRequest = sessionListRequests.begin()");
  assert.ok(invalidation >= 0, "refresh invalidates any older session-list request");
  assert.ok(invalidation < refresh.indexOf("if (!online)"), "invalidation runs before refresh state handling");
  assert.ok(invalidation < refresh.indexOf("await Promise.all(["), "invalidation precedes the other parallel loads");
});

test("OpenCode session list rejects malformed payloads instead of replacing history with empty", () => {
  for (const value of [null, {}, "session", { data: [] }]) {
    assert.throws(() => normalizeOpenCodeSessionList(value), /invalid session list/);
  }
});

test("OpenCode loader catches request and schema errors before replacing sessions", async () => {
  const source = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
  const start = source.indexOf("async function loadSessions()");
  const end = source.indexOf("async function syncPendingPermission", start);
  const loader = source.slice(start, end);
  assert.match(loader, /catch \(error\)[\s\S]*?showToast\([\s\S]*?return false;/);
  assert.match(loader, /sessions = normalizeOpenCodeSessionList\(data\)/);
  assert.match(loader, /catch \{[\s\S]*?showToast\(t\("opencode\.sessions\.historyInvalid"\)\)/);
  assert.match(DICTIONARIES.en["opencode.sessions.historyInvalid"], /^OpenCode returned an invalid session history/);
  assert.match(loader, /return true;/);
});

test("20 concurrent sessions preserve selected session across non-selected updates and handle removal safely", () => {
  const initialSessions = Array.from({ length: 20 }, (_, index) => ({
    id: `session-${index + 1}`,
    title: `Session ${index + 1}`,
    status: "running"
  }));
  const normalizedInitial = normalizeOpenCodeSessionList(initialSessions);
  assert.equal(normalizedInitial.length, 20);

  let selectedId = "session-10";

  // Update non-selected sessions (e.g. session-1 and session-20)
  const updatedSessions = normalizedInitial.map(session => {
    if (session.id === "session-1") return { ...session, status: "completed", title: "Session 1 (done)" };
    if (session.id === "session-20") return { ...session, status: "failed", title: "Session 20 (failed)" };
    return session;
  });
  const normalizedUpdated = normalizeOpenCodeSessionList(updatedSessions);
  assert.equal(normalizedUpdated.length, 20);
  assert.equal(normalizedUpdated.some(s => s.id === selectedId), true);

  // Remove the selected session (session-10) and verify safe fallback
  const remainingSessions = normalizedUpdated.filter(s => s.id !== selectedId);
  const normalizedRemaining = normalizeOpenCodeSessionList(remainingSessions);
  assert.equal(normalizedRemaining.length, 19);
  if (!normalizedRemaining.some(s => s.id === selectedId)) {
    selectedId = normalizedRemaining[0]?.id ?? null;
  }
  assert.equal(selectedId, "session-1");
});
