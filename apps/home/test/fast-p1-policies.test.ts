import test from "node:test";
import assert from "node:assert/strict";
import {
  FAST_UI_API_PREFIX,
  matchFastTerminalRoute,
  matchFastFilesRoute,
  matchFastProjectsRoute
} from "../server/fast-p1-policies.ts";

const UUID = "12345678-1234-1234-1234-1234567890ab";

test("#323 terminal policy allows explicit routes and rejects traversal or invalid methods", () => {
  assert.equal(matchFastTerminalRoute("GET", `${FAST_UI_API_PREFIX}/terminal/sessions`), "/api/terminal/sessions");
  assert.equal(matchFastTerminalRoute("POST", `${FAST_UI_API_PREFIX}/terminal/sessions`), "/api/terminal/sessions");
  assert.equal(matchFastTerminalRoute("POST", `${FAST_UI_API_PREFIX}/terminal/sessions/${UUID}/claim`), `/api/terminal/sessions/${UUID}/claim`);
  assert.equal(matchFastTerminalRoute("GET", `${FAST_UI_API_PREFIX}/terminal/sessions/${UUID}/socket?after=42`), `/api/terminal/sessions/${UUID}/socket?after=42`);
  assert.equal(matchFastTerminalRoute("POST", `${FAST_UI_API_PREFIX}/terminal/sessions/sess_1/input`), "/api/terminal/sessions/sess_1/input");
  assert.equal(matchFastTerminalRoute("DELETE", `${FAST_UI_API_PREFIX}/terminal/sessions/sess_1`), "/api/terminal/sessions/sess_1");

  assert.equal(matchFastTerminalRoute("DELETE", `${FAST_UI_API_PREFIX}/terminal/sessions`), null);
  assert.equal(matchFastTerminalRoute("GET", `${FAST_UI_API_PREFIX}/terminal/sessions/../etc/passwd`), null);
  assert.equal(matchFastTerminalRoute("GET", `${FAST_UI_API_PREFIX}/terminal/sessions/not-a-uuid/socket`), null);
});

test("#324 files/attachments policy allows explicit routes and rejects traversal", () => {
  assert.equal(matchFastFilesRoute("POST", `${FAST_UI_API_PREFIX}/llm/attachments`), "/api/llm/attachments");
  assert.equal(matchFastFilesRoute("DELETE", `${FAST_UI_API_PREFIX}/llm/attachments/att_1`), "/api/llm/attachments/att_1");
  assert.equal(matchFastFilesRoute("GET", `${FAST_UI_API_PREFIX}/projects/proj_1/files`), "/api/projects/proj_1/files");
  assert.equal(matchFastFilesRoute("GET", `${FAST_UI_API_PREFIX}/artifacts/art_1/download`), "/api/artifacts/art_1/download");

  assert.equal(matchFastFilesRoute("DELETE", `${FAST_UI_API_PREFIX}/projects/proj_1/files`), null);
  assert.equal(matchFastFilesRoute("GET", `${FAST_UI_API_PREFIX}/projects/../secret/files`), null);
});

test("#325 projects policy allows explicit CRUD/git/index routes and rejects arbitrary paths", () => {
  assert.equal(matchFastProjectsRoute("GET", `${FAST_UI_API_PREFIX}/projects`), "/api/projects");
  assert.equal(matchFastProjectsRoute("POST", `${FAST_UI_API_PREFIX}/projects`), "/api/projects");
  assert.equal(matchFastProjectsRoute("GET", `${FAST_UI_API_PREFIX}/projects/proj_1/git/status`), "/api/projects/proj_1/git/status");
  assert.equal(matchFastProjectsRoute("POST", `${FAST_UI_API_PREFIX}/projects/proj_1/index/rebuild`), "/api/projects/proj_1/index/rebuild");
  assert.equal(matchFastProjectsRoute("DELETE", `${FAST_UI_API_PREFIX}/projects/proj_1/index`), "/api/projects/proj_1/index");

  assert.equal(matchFastProjectsRoute("DELETE", `${FAST_UI_API_PREFIX}/projects`), null);
  assert.equal(matchFastProjectsRoute("GET", `${FAST_UI_API_PREFIX}/projects/proj_1/git/../../etc`), null);
});
