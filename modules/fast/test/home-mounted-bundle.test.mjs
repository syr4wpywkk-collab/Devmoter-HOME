import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { FAST_HOME_API, fastAppPath } from "../src/home-mount-paths.mjs";

test("mounted API paths stay inside HOME cookie scope while assets stay in app mount", () => {
  assert.equal(fastAppPath("/api/auth/status", "/apps/fast/login.html"), FAST_HOME_API + "auth/status");
  assert.equal(fastAppPath("/api/office/documents?limit=10", "/apps/fast/"), FAST_HOME_API + "office/documents?limit=10");
  assert.equal(fastAppPath("/login.html", "/apps/fast/"), "/apps/fast/login.html");
  assert.equal(fastAppPath("/api/auth/status", "/login.html"), "/api/auth/status");
});
test("separate Vite build does not copy the root service worker or installable manifest", async () => {
  const config = await readFile(new URL("../vite.home.config.ts", import.meta.url), "utf8");
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(config, /publicDir: false/);
  assert.match(config, /outDir: "dist-home"/);
  assert.match(pkg.scripts["build:home"], /vite build --config vite\.home\.config\.ts/);
  assert.doesNotMatch(config, /fileName: "(?:sw\.js|manifest\.webmanifest|pair\.html)"/);
});
test("mounted login uses explicit HOME auth routes and never redirects to standalone root", async () => {
  const login = await readFile(new URL("../public/login.js", import.meta.url), "utf8");
  assert.match(login, /const HOME_API = "\/api\/home\/v1\/workspaces\/fast-ui\/"/);
  assert.match(login, /!MOUNTED_AUTH\.has\(path\)/);
  assert.match(login, /location\.replace\(FAST_ENTRY\)/);
  assert.doesNotMatch(login, /location\.replace\("\/"\)/);
});
