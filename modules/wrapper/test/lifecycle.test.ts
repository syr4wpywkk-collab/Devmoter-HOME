import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { detectHost } from "../src/build/host.ts";
import { makeService, mockServer, siteHandler, createApproveBuild, dirContains } from "./helpers.ts";
import { RefusedError } from "../src/service.ts";
import { loadConfig } from "../src/config.ts";

const sandbox = detectHost().sandbox.bubblewrap;

test("simple wrapper: generate, start, serve with CSP, stop, export, delete", async () => {
  const site = await mockServer(siteHandler());
  const service = makeService();
  try {
    const id = await createApproveBuild(service, { name: "Simple", url: site.url, allowPrivateNetwork: true, platforms: ["pwa", "tauri", "electron"] });
    const { files, build } = service.sourceFiles(id);
    assert.ok(build);
    for (const f of ["public/index.html", "public/manifest.webmanifest", "public/sw.js", "server.mjs", "wrapper.manifest.json", "desktop/tauri/src-tauri/src/main.rs", "desktop/electron/main.js"]) assert.ok(files.includes(f), f);
    const view = await service.start(id);
    assert.equal(view.status, "running");
    assert.equal(view.running?.kind, "static");
    const url = view.running!.url;
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-security-policy") ?? "", new RegExp(`frame-src ${site.origin}`));
    assert.match(await res.text(), /<iframe id="frame"/);
    const config = await (await fetch(`${url}config.json`)).json() as { framed: boolean; targetUrl: string };
    assert.equal(config.framed, true);
    assert.equal((await fetch(`${url}__wrapper/data/bookmarks`)).status, 404, "no backend, no data API");
    assert.equal((await fetch(`${url}..%2f..%2fapp.json`)).status, 404);
    const workflow = service.getApp(id).app.workflow;
    assert.equal(workflow.find((s) => s.id === "terms")?.status, "attention", "a terms link is a notice, not a stop");
    assert.equal(workflow.find((s) => s.id === "smoke")?.status, "done");
    await service.stop(id);
    await assert.rejects(fetch(url));
    assert.equal(service.getApp(id).app.status, "stopped");

    const exported = service.exportSource(id);
    const list = spawnSync("tar", ["-tzf", exported.file], { encoding: "utf8" });
    assert.equal(list.status, 0, list.stderr);
    assert.ok(list.stdout.includes(`${id}/public/index.html`));
    assert.ok(list.stdout.includes(`${id}/DEPENDENCIES.md`));
    const out = fs.mkdtempSync(path.join(service.config.dataDir, "x-"));
    assert.equal(spawnSync("tar", ["-xzf", exported.file, "-C", out]).status, 0);
    assert.equal(fs.readFileSync(path.join(out, id, "server.mjs"), "utf8"), fs.readFileSync(path.join(service.config.dataDir, "apps", id, "builds", build!, "server.mjs"), "utf8"));

    await assert.rejects(service.deleteApp(id, "wrong", false), RefusedError);
    await service.deleteApp(id, id, false);
    assert.equal(service.listApps().length, 0);
  } finally {
    await service.shutdown();
    await site.close();
  }
});

test("simple wrapper: a site that forbids framing gets a launcher, not an iframe", async () => {
  const site = await mockServer(siteHandler("deny"));
  const service = makeService();
  try {
    const id = await createApproveBuild(service, { name: "No Frame", url: site.url, allowPrivateNetwork: true, platforms: ["pwa"] });
    const cfg = JSON.parse(fs.readFileSync(path.join(service.config.dataDir, "apps", id, "builds", service.sourceFiles(id).build!, "public/config.json"), "utf8"));
    assert.equal(cfg.framed, false);
    const csp = fs.readFileSync(path.join(service.config.dataDir, "apps", id, "builds", service.sourceFiles(id).build!, "public/csp.txt"), "utf8");
    assert.match(csp, /frame-src 'none'/);
  } finally {
    await site.close();
  }
});

test("unauthorized operations are refused", async () => {
  const site = await mockServer(siteHandler());
  const service = makeService();
  try {
    const { app, manifest } = await service.createApp({ name: "Guarded", url: site.url, allowPrivateNetwork: true });
    await assert.rejects(service.build(app.id), /approve/);
    assert.throws(() => service.approve(app.id, "0".repeat(64)), /changed/);
    await assert.rejects(service.start(app.id), /build/);
    service.approve(app.id, app.manifestHash);
    await service.build(app.id);

    const widened = structuredClone(manifest);
    widened.network.allowedOrigins.push("https://tracker.example.com");
    const update = service.updateManifest(app.id, widened);
    assert.deepEqual(update.escalations.map((e) => e.value), ["https://tracker.example.com"]);
    assert.equal(update.app.status, "needs-reapproval");
    await assert.rejects(service.build(app.id), /approve/);
    // The last approved build keeps running with its old permissions; the widened manifest is never built unapproved.
    assert.equal((await service.start(app.id)).status, "running");
    await service.stop(app.id);

    const exposed = structuredClone(manifest);
    exposed.network.exposure = "external";
    assert.ok(service.updateManifest(app.id, exposed).issues.length > 0, "external publication cannot be configured");

    service.approve(app.id, service.getApp(app.id).app.manifestHash);
    await service.build(app.id);
    await service.quarantine(app.id, "suspicious redirect");
    await assert.rejects(service.start(app.id), /quarantined/);
    await assert.rejects(service.build(app.id), /quarantined/);
    service.release(app.id);
    const refused = service.activity.list(100, app.id).filter((e) => e.outcome === "refused");
    assert.ok(refused.length >= 3);
  } finally {
    await service.shutdown();
    await site.close();
  }
});

test("build failure keeps the previous build running (recovery)", async () => {
  const site = await mockServer(siteHandler());
  let fail = false;
  const service = makeService({ buildCheck: async () => (fail ? { ok: false, output: "simulated compiler error" } : { ok: true, output: "ok" }) });
  try {
    const id = await createApproveBuild(service, { name: "Recover", url: site.url, allowPrivateNetwork: true });
    const first = service.sourceFiles(id).build;
    fail = true;
    const { build, app } = await service.build(id);
    assert.equal(build.ok, false);
    assert.equal(app.currentBuild, first);
    assert.match(app.lastBuildError ?? "", /simulated/);
    assert.equal(fs.readdirSync(path.join(service.config.dataDir, "apps", id, "builds")).filter((n) => n.startsWith(".staging")).length, 0);
    const started = await service.start(id);
    assert.equal(started.status, "running");
    await service.stop(id);
    fail = false;
    const second = (await service.build(id)).build.id;
    assert.equal(service.rollback(id, first!).currentBuild, first);
    assert.notEqual(first, second);
  } finally {
    await service.shutdown();
    await site.close();
  }
});

test("no unintended external publication", async () => {
  assert.throws(() => loadConfig({ DEVMOTER_WRAPPER_HOST: "0.0.0.0" }), /loopback/);
  assert.throws(() => loadConfig({ DEVMOTER_WRAPPER_HOST: "192.168.1.5" }), /loopback/);
  assert.equal(loadConfig({}).host, "127.0.0.1");
  const site = await mockServer(siteHandler());
  const service = makeService();
  try {
    const id = await createApproveBuild(service, { name: "Loopback", url: site.url, allowPrivateNetwork: true });
    const { running } = await service.start(id);
    const res = await fetch(running!.url.replace("127.0.0.1", "localhost"));
    assert.equal(res.status, 200);
    const rebinding = await new Promise<number>((resolve) => {
      import("node:http").then(({ request }) => {
        const r = request({ host: "127.0.0.1", port: running!.port, path: "/", headers: { host: "evil.example.com" } }, (resp) => { resp.resume(); resolve(resp.statusCode ?? 0); });
        r.end();
      });
    });
    assert.equal(rebinding, 421, "DNS rebinding via Host header is refused");
  } finally {
    await service.shutdown();
    await site.close();
  }
});

test("sandbox unavailable: backend apps are refused instead of running unsandboxed", async () => {
  const site = await mockServer(siteHandler());
  const service = makeService({ sandboxAvailable: () => false });
  try {
    const { app } = await service.createApp({ name: "Needs Sandbox", url: site.url, allowPrivateNetwork: true, enhancements: ["bookmarks"] });
    service.approve(app.id, app.manifestHash);
    const { build } = await service.build(app.id);
    assert.equal(build.ok, false);
    assert.match(build.log.join("\n"), /sandbox unavailable/);
    const plain = await createApproveBuild(service, { name: "Static Only", url: site.url, allowPrivateNetwork: true });
    assert.equal(service.getApp(plain).app.workflow.find((s) => s.id === "build")?.status, "skipped");
  } finally {
    await service.shutdown();
    await site.close();
  }
});

test("enhanced wrapper: per-app SQLite databases are separate", { skip: !sandbox && "bubblewrap not available" }, async () => {
  const site = await mockServer(siteHandler());
  const service = makeService();
  try {
    const a = await createApproveBuild(service, { name: "Notes A", url: site.url, allowPrivateNetwork: true, enhancements: ["bookmarks"] });
    const b = await createApproveBuild(service, { name: "Notes B", url: site.url, allowPrivateNetwork: true, enhancements: ["bookmarks"] });
    const ma = service.getApp(a).manifest;
    assert.equal(ma.mode, "enhanced-wrapper");
    assert.equal(ma.database.engine, "sqlite");
    const ra = (await service.start(a)).running!;
    const rb = (await service.start(b)).running!;
    assert.equal(ra.kind, "sandboxed");
    const headers = { "content-type": "application/json", "x-wrapper-app": "1" };
    const created = await fetch(`${ra.url}__wrapper/data/bookmarks`, { method: "POST", headers, body: JSON.stringify({ title: "Inbox", url: `${site.origin}/inbox` }) });
    assert.equal(created.status, 201);
    const outside = await fetch(`${ra.url}__wrapper/data/bookmarks`, { method: "POST", headers, body: JSON.stringify({ title: "x", url: "https://evil.example.com/" }) });
    assert.equal(outside.status, 400, "bookmarks only for allowed origins");
    assert.equal(((await (await fetch(`${ra.url}__wrapper/data/bookmarks`, { headers })).json()) as unknown[]).length, 1);
    assert.equal(((await (await fetch(`${rb.url}__wrapper/data/bookmarks`, { headers })).json()) as unknown[]).length, 0);
    assert.ok(fs.existsSync(path.join(service.config.dataDir, "apps", a, "data", "app.sqlite")));
    assert.ok(fs.existsSync(path.join(service.config.dataDir, "apps", b, "data", "app.sqlite")));
    // Framed target content is cross-origin: its requests to the data API are refused.
    const framed = await fetch(`${ra.url}__wrapper/data/bookmarks`, { headers: { ...headers, origin: site.origin } });
    assert.equal(framed.status, 403);
    assert.equal((await fetch(`${ra.url}__wrapper/data/bookmarks`)).status, 403, "missing app header");
    await service.stop(a);
    const kept = await service.deleteApp(a, a, false);
    assert.ok(kept.dataKeptAt && fs.existsSync(path.join(kept.dataKeptAt, "app.sqlite")), "deleting the app keeps its data unless asked");
    await service.stop(b);
    const gone = await service.deleteApp(b, b, true);
    assert.equal(gone.dataKeptAt, null);
    assert.equal(dirContains(path.join(service.config.dataDir, "apps"), "Inbox").length, 0);
  } finally {
    await service.shutdown();
    await site.close();
  }
});

test("a quarantine set during a build survives it; long failure streaks keep the current build startable", async () => {
  const site = await mockServer(siteHandler());
  let check: () => Promise<{ ok: boolean; output: string }> = async () => ({ ok: true, output: "ok" });
  const service = makeService({ buildCheck: () => check() });
  try {
    const id = await createApproveBuild(service, { name: "Race", url: site.url, allowPrivateNetwork: true });
    let release!: () => void;
    const pending = new Promise<void>((r) => { release = r; });
    check = async () => { await pending; return { ok: true, output: "ok" }; };
    const building = service.build(id);
    await new Promise((r) => setTimeout(r, 50));
    await service.quarantine(id, "manual during build");
    release();
    await building;
    assert.ok(service.getApp(id).app.quarantine, "quarantine is not overwritten by the build");
    service.release(id);

    check = async () => ({ ok: false, output: "simulated failure" });
    for (let i = 0; i < 22; i++) await service.build(id);
    const { app } = service.getApp(id);
    assert.ok(app.builds.some((b) => b.id === app.currentBuild));
    assert.equal((await service.start(id)).status, "running");
  } finally {
    await service.shutdown();
    await site.close();
  }
});
