import test from "node:test";
import assert from "node:assert/strict";
import { fastAppPath, fastWebSocketUrl, isFastHomeMounted } from "../src/home-mount-paths.mjs";

test("standalone and mounted operation paths retain query and fragment", () => {
  const path = "/api/projects/p1/context?q=a%2Fb#last";
  assert.equal(fastAppPath(path, "/"), path);
  assert.equal(fastAppPath(path, "/apps/agent/"), path);
  assert.equal(fastAppPath(path, "/apps/fast/"), "/api/home/v1/workspaces/fast-ui/" + path.slice(5));
  assert.equal(fastAppPath("/login.html", "/apps/fast"), "/apps/fast/login.html");
  assert.equal(fastAppPath("/pdfjs/pdf.worker.mjs", "/apps/fast/index.html"), "/apps/fast/pdfjs/pdf.worker.mjs");
  assert.equal(isFastHomeMounted("/apps/fast-other/"), false);
});

test("reject absolute URLs, double mounting, traversal and encoded path separators", () => {
  for (const path of ["https://example.com", "//example.com", "/\\evil.test", "/api/../secret", "/api/%2e%2e/secret", "/api/a%2Fb", "/api/a%5Cb", "/api/%252e", "/api/%00", "/apps/fast/api/health", "/api/home/v1/workspaces/fast-ui/health"]) {
    assert.throws(() => fastAppPath(path, "/apps/fast/"), TypeError, path);
  }
});

test("socket URL keeps the actual browser origin and fixed module path", () => {
  assert.equal(fastWebSocketUrl("/api/browser/sessions/s1/socket", { pathname: "/apps/fast/", origin: "https://pc.example.ts.net" }), "wss://pc.example.ts.net/api/home/v1/workspaces/fast-ui/browser/sessions/s1/socket");
  assert.equal(fastWebSocketUrl("/api/browser/sessions/s1/socket", { pathname: "/", origin: "http://127.0.0.1:8787" }), "ws://127.0.0.1:8787/api/browser/sessions/s1/socket");
});
