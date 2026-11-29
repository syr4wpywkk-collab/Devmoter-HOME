import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { detectHost } from "../src/build/host.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWrapperServer } from "../src/server.ts";
import { WrapperService } from "../src/service.ts";
import { tempConfig, mockServer, siteHandler } from "./helpers.ts";
import { generateApp } from "../src/generator/index.ts";
import { scanGenerated } from "../src/security/scan.ts";
import { runSandboxed } from "../src/build/sandbox.ts";
import { createTarGz } from "../src/export/tar.ts";

async function startControl() {
  const config = tempConfig();
  const service = new WrapperService(config);
  const created = createWrapperServer(service);
  await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
  const port = (created.server.address() as AddressInfo).port;
  // The server pins Host to its configured port; align it with the ephemeral one.
  (service.config as { port: number }).port = port;
  const restarted = createWrapperServer(service);
  created.server.close();
  await new Promise<void>((resolve) => restarted.server.listen(port, "127.0.0.1", resolve));
  return { service, server: restarted.server, token: restarted.csrfToken, base: `http://127.0.0.1:${port}` };
}

test("control API: CSRF, origin and Host checks block requests from app WebViews", async () => {
  const { service, server, token, base } = await startControl();
  const site = await mockServer(siteHandler());
  try {
    const boot = await (await fetch(`${base}/api/bootstrap`)).json() as { csrfToken: string; settings: { exposure: string } };
    assert.equal(boot.csrfToken, token);
    assert.equal(boot.settings.exposure, "loopback");
    const body = JSON.stringify({ name: "Via API", url: site.url, allowPrivateNetwork: true });
    assert.equal((await fetch(`${base}/api/apps`, { method: "POST", headers: { "content-type": "application/json" }, body })).status, 403, "no token");
    assert.equal((await fetch(`${base}/api/apps`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token, origin: "http://127.0.0.1:47100" }, body })).status, 403, "a generated app's origin");
    assert.equal((await fetch(`${base}/api/apps`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token, "sec-fetch-site": "cross-site" }, body })).status, 403);
    assert.equal((await fetch(`${base}/api/apps`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403, "cross-site reads are refused too");
    const ok = await fetch(`${base}/api/apps`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token }, body });
    assert.equal(ok.status, 201);
    const bad = await fetch(`${base}/api/apps`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token }, body: JSON.stringify({ name: "x", url: "javascript:alert(1)" }) });
    assert.equal(bad.status, 400);
    assert.ok(((await bad.json()) as { issues: string[] }).issues.length > 0);
    const big = await fetch(`${base}/api/apps`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token }, body: JSON.stringify({ name: "x".repeat(300 * 1024) }) }).catch(() => null);
    assert.ok(!big || big.status === 413);
    const rebinding = await new Promise<number>((resolve) => {
      import("node:http").then(({ request }) => {
        const r = request(`${base}/api/apps`, { headers: { host: "attacker.example:80" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        r.end();
      });
    });
    assert.equal(rebinding, 421);
    assert.equal((server.address() as AddressInfo).address, "127.0.0.1");
  } finally {
    server.close();
    await service.shutdown();
    await site.close();
  }
});

test("generator: desktop projects deny remote content any privileged access", async () => {
  const site = await mockServer(siteHandler());
  const service = new WrapperService(tempConfig());
  try {
    const { manifest } = await service.createApp({ name: "Desktop", url: site.url, allowPrivateNetwork: true, platforms: ["pwa", "tauri", "electron"] });
    const files = generateApp(manifest, { frameAllowed: true, generatedAt: "2026-01-01T00:00:00Z" });
    assert.deepEqual(generateApp(manifest, { frameAllowed: true, generatedAt: "2026-01-01T00:00:00Z" }), files, "deterministic output");
    const electron = files["desktop/electron/main.js"];
    for (const s of ["contextIsolation: true", "nodeIntegration: false", "sandbox: true", "setPermissionRequestHandler", "setWindowOpenHandler", "will-navigate"]) assert.ok(electron.includes(s), s);
    const cap = JSON.parse(files["desktop/tauri/src-tauri/capabilities/default.json"]);
    assert.deepEqual(cap.permissions, []);
    assert.equal(JSON.parse(files["desktop/tauri/src-tauri/tauri.conf.json"]).app.withGlobalTauri, false);
    assert.match(files["desktop/tauri/src-tauri/src/main.rs"], /on_navigation/);
    assert.doesNotMatch(files["public/index.html"], /allow-top-navigation/);
    assert.deepEqual(scanGenerated(manifest, files).filter((f) => f.severity === "block"), []);
    const tampered = { ...files, "desktop/electron/main.js": electron.replace("nodeIntegration: false", "nodeIntegration: true") };
    assert.ok(scanGenerated(manifest, tampered).some((f) => f.rule === "electron-webpreferences"));
    const leaked = { ...files, "public/config.json": files["public/config.json"].replace("{", "{\"k\":\"my-configured-secret-1234\",") };
    assert.ok(scanGenerated(manifest, leaked, ["my-configured-secret-1234"]).some((f) => f.rule === "secret-leak"));
  } finally {
    await site.close();
  }
});

const bwrap = detectHost().sandbox.bubblewrap;

test("sandbox: no network, no host home, no inherited secrets", { skip: !bwrap && "bubblewrap not available" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-sbx-"));
  fs.writeFileSync(path.join(dir, "probe.mjs"), `
import fs from "node:fs";
const out = { env: Object.keys(process.env).sort(), home: fs.existsSync(${JSON.stringify(os.homedir())}), write: true };
try { fs.writeFileSync("/work/x", "1"); } catch { out.write = false; }
try { await fetch("http://1.1.1.1/", { signal: AbortSignal.timeout(2000) }); out.net = true; } catch { out.net = false; }
console.log(JSON.stringify(out));
`);
  process.env.WRAPPER_TEST_SECRET = "should-not-leak";
  const result = await runSandboxed(process.execPath, ["--max-old-space-size=64", "/work/probe.mjs"], dir);
  delete process.env.WRAPPER_TEST_SECRET;
  assert.equal(result.ran, true, result.refusedReason ?? "");
  const out = JSON.parse(result.output.trim().split("\n").pop() as string);
  assert.equal(out.net, false);
  assert.equal(out.home, false);
  assert.equal(out.write, false, "the work directory is read-only");
  assert.ok(!out.env.includes("WRAPPER_TEST_SECRET"));
  const timed = await runSandboxed(process.execPath, ["-e", "for(;;){}"], dir, { timeoutMs: 1000, memoryBytes: 0, cpuSeconds: 30, maxOutputBytes: 1024, maxFileBytes: 1024 });
  assert.equal(timed.timedOut, true);
});

test("tar export rejects unsafe paths and writes long names with a prefix", () => {
  assert.throws(() => createTarGz([{ path: "../evil", content: "x" }]));
  assert.throws(() => createTarGz([{ path: "/abs", content: "x" }]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-tar-"));
  const long = `${"a".repeat(60)}/${"b".repeat(60)}/file.txt`;
  fs.writeFileSync(path.join(dir, "t.tar.gz"), createTarGz([{ path: long, content: "hello" }]));
  assert.equal(spawnSync("tar", ["-xzf", "t.tar.gz"], { cwd: dir }).status, 0);
  assert.equal(fs.readFileSync(path.join(dir, long), "utf8"), "hello");
});

test("generator: Android project keeps remote content unprivileged", async () => {
  const site = await mockServer(siteHandler());
  const service = new WrapperService(tempConfig());
  try {
    const { manifest, issues } = await service.createApp({ name: "Mobile", url: site.url, allowPrivateNetwork: true, platforms: ["pwa", "android"] });
    assert.deepEqual(issues, []);
    assert.ok(manifest.platforms.includes("android"));
    const files = generateApp(manifest, { frameAllowed: true, generatedAt: "2026-01-01T00:00:00Z" });
    const activity = files["mobile/android/app/src/main/java/dev/devmoter/wrapper/mobile/MainActivity.java"];
    assert.ok(activity, "MainActivity generated under the app package");
    assert.match(activity, /START_URL = "http:\/\/10\.0\.2\.2:\d+\/"/, "loopback targets map to the emulator host alias");
    assert.doesNotMatch(activity, /addJavascriptInterface/);
    const net = files["mobile/android/app/src/main/res/xml/network_security_config.xml"];
    assert.match(net, /<base-config cleartextTrafficPermitted="false">/);
    assert.match(net, /<domain includeSubdomains="false">10\.0\.2\.2<\/domain>/);
    assert.deepEqual(scanGenerated(manifest, files).filter((f) => f.severity === "block"), []);
    const bridged = { ...files, "mobile/android/app/src/main/java/dev/devmoter/wrapper/mobile/MainActivity.java": activity.replace("setContentView(web);", "web.addJavascriptInterface(this, \"x\"); setContentView(web);") };
    assert.ok(scanGenerated(manifest, bridged).some((f) => f.rule === "android-bridge"));
    const perms = { ...files, "mobile/android/app/src/main/AndroidManifest.xml": files["mobile/android/app/src/main/AndroidManifest.xml"].replace("<application", "<uses-permission android:name=\"android.permission.CAMERA\" />\n    <application") };
    assert.ok(scanGenerated(manifest, perms).some((f) => f.rule === "android-permissions"));
  } finally {
    await site.close();
  }
});

test("generator: iOS Xcode project and IPA build targets", async () => {
  const site = await mockServer(siteHandler());
  const service = new WrapperService(tempConfig());
  try {
    const { manifest, issues } = await service.createApp({ name: "Phone App", url: site.url, allowPrivateNetwork: true, platforms: ["pwa", "ios"] });
    assert.deepEqual(issues, []);
    const files = generateApp(manifest, { frameAllowed: true, generatedAt: "2026-01-01T00:00:00Z" });
    const pbx = files["mobile/ios/PhoneApp.xcodeproj/project.pbxproj"];
    assert.ok(pbx);
    assert.match(pbx, /PRODUCT_BUNDLE_IDENTIFIER = dev\.devmoter\.wrapper\.phone-app;/);
    const ids = [...pbx.matchAll(/^\t\t([0-9A-F]{24}) /gm)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, "object ids are unique");
    for (const ref of pbx.matchAll(/= ([0-9A-F]{24})[ ;]/g)) assert.ok(ids.includes(ref[1]), `dangling reference ${ref[1]}`);
    assert.ok(files["mobile/ios/PhoneApp.xcodeproj/xcshareddata/xcschemes/PhoneApp.xcscheme"]);
    assert.match(files["mobile/ios/PhoneApp/Info.plist"], /NSExceptionAllowsInsecureHTTPLoads/, "loopback http target gets a host-scoped ATS exception");
    assert.doesNotMatch(files["mobile/ios/PhoneApp/Info.plist"], /NSAllowsArbitraryLoads/);
    assert.match(files["mobile/ios/ci/build-ipa.sh"], /CODE_SIGNING_ALLOWED=NO/);
    assert.match(files["mobile/ios/ci/github-actions/ios-ipa.yml"], /runs-on: macos-15/);
    assert.match(files["mobile/ios/ci/github-actions/ios-ipa.yml"], /workflow_dispatch/);
    assert.ok(files["mobile/ios/ci/codemagic.yaml"]);
    const controller = files["mobile/ios/PhoneApp/WebViewController.swift"];
    assert.match(controller, /Content-Disposition/);
    assert.match(controller, /url\.scheme == "blob"/);
    assert.match(controller, /Self\.allowed\(url\) \|\| Self\.allowedBlob\(url\)/);
    assert.deepEqual(scanGenerated(manifest, files).filter((f) => f.severity === "block"), []);
    const bridged = { ...files, "mobile/ios/PhoneApp/WebViewController.swift": files["mobile/ios/PhoneApp/WebViewController.swift"].replace("import WebKit", "import WebKit // WKScriptMessageHandler") };
    assert.ok(scanGenerated(manifest, bridged).some((f) => f.rule === "ios-bridge"));

    service.approve(manifest.id, service.getApp(manifest.id).app.manifestHash);
    await service.build(manifest.id);
    const { artifact } = service.exportIos(manifest.id);
    const list = spawnSync("tar", ["-tvzf", service.exportFile(artifact.name)], { encoding: "utf8" });
    assert.equal(list.status, 0);
    assert.match(list.stdout, /-rwxr-xr-x .*phone-app\/mobile\/ios\/ci\/build-ipa\.sh/);
    await assert.rejects(service.buildApk(manifest.id), /no Android project/);
  } finally {
    await service.shutdown();
    await site.close();
  }
});


test("generator: Android package ids never collide", async () => {
  const { androidPackage } = await import("../src/generator/android.ts");
  assert.notEqual(androidPackage("new"), androidPackage("new-app"));
  assert.equal(androidPackage("my-notes"), "dev.devmoter.wrapper.my_notes");
});
