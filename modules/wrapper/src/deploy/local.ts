import http from "node:http";
import net from "node:net";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { ApplicationManifest } from "../../../../packages/wrapper-contracts/src/index.ts";
import { resolveInside } from "../fs-util.ts";

export class DeployRefusedError extends Error {}

export interface RunningApp {
  appId: string;
  port: number;
  kind: "static" | "sandboxed";
  startedAt: string;
  url: string;
}

interface Instance extends RunningApp {
  stop: () => Promise<void>;
  exited: boolean;
}

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8" };

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

function waitForPort(port: number, timeoutMs: number, alive: () => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      if (!alive()) return resolve(false);
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => { socket.destroy(); if (Date.now() > deadline) resolve(false); else setTimeout(attempt, 100); });
    };
    attempt();
  });
}

export interface DeployerOptions {
  portRange: [number, number];
  sandboxAvailable: () => boolean;
}

/**
 * Local Deployment Manager. Everything binds 127.0.0.1; there is no code path
 * that listens elsewhere. Apps without a backend are served by Wrapper itself
 * (no generated code runs); apps with a backend run their own server.mjs inside
 * bubblewrap with a cleared environment, refusing when the sandbox is missing.
 */
export class LocalDeployer {
  private readonly instances = new Map<string, Instance>();
  private readonly options: DeployerOptions;

  constructor(options: DeployerOptions) {
    this.options = options;
  }

  get(appId: string): RunningApp | null {
    const instance = this.instances.get(appId);
    if (!instance || instance.exited) return null;
    const { stop: _stop, exited: _exited, ...info } = instance;
    return info;
  }

  list(): RunningApp[] {
    return [...this.instances.keys()].map((id) => this.get(id)).filter((r): r is RunningApp => r !== null);
  }

  /** Each app starts probing at a port derived from its id, so an installed PWA keeps its origin across restarts. */
  private async allocatePort(appId: string): Promise<number> {
    const used = new Set([...this.instances.values()].map((i) => i.port));
    const [low, high] = this.options.portRange;
    const size = high - low + 1;
    const offset = createHash("sha256").update(appId).digest().readUInt32BE(0) % size;
    for (let i = 0; i < size; i++) {
      const port = low + ((offset + i) % size);
      if (!used.has(port) && (await portFree(port))) return port;
    }
    throw new DeployRefusedError("no free local port in the configured range");
  }

  async start(manifest: ApplicationManifest, sourceDir: string, dataDir: string, logFile: string, secretEnv: Record<string, string>): Promise<RunningApp> {
    if (this.get(manifest.id)) throw new DeployRefusedError("already running");
    if (manifest.deploy.host !== "127.0.0.1" || manifest.network.exposure !== "loopback") throw new DeployRefusedError("only loopback deployment is supported; external publication is not available");
    const port = await this.allocatePort(manifest.id);
    const instance = manifest.backend.framework === "none"
      ? await this.startStatic(manifest.id, port, sourceDir, logFile)
      : await this.startSandboxed(manifest.id, port, sourceDir, dataDir, logFile, secretEnv);
    this.instances.set(manifest.id, instance);
    return this.get(manifest.id) as RunningApp;
  }

  async stop(appId: string): Promise<boolean> {
    const instance = this.instances.get(appId);
    if (!instance) return false;
    this.instances.delete(appId);
    await instance.stop();
    return true;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.instances.keys()].map((id) => this.stop(id)));
  }

  private async startStatic(appId: string, port: number, sourceDir: string, logFile: string): Promise<Instance> {
    const publicDir = path.join(sourceDir, "public");
    const csp = fs.readFileSync(path.join(publicDir, "csp.txt"), "utf8").trim();
    const log = fs.createWriteStream(logFile, { flags: "a", mode: 0o600 });
    const server = http.createServer((req, res) => {
      const headers = { "content-security-policy": csp, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cross-origin-opener-policy": "same-origin" };
      const finish = (status: number, body?: string) => {
        log.write(`${new Date().toISOString()} ${req.method} ${(req.url ?? "").split("?")[0].slice(0, 120)} ${status}\n`);
        if (body !== undefined) { res.writeHead(status, { ...headers, "content-type": "application/json" }); res.end(body); }
      };
      if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return finish(421, "{\"error\":\"unexpected Host header\"}");
      if (req.method !== "GET" && req.method !== "HEAD") return finish(405, "{\"error\":\"method not allowed\"}");
      let rel = (req.url ?? "/").split("?")[0];
      try { rel = decodeURIComponent(rel); } catch { return finish(400, "{\"error\":\"bad path\"}"); }
      if (rel.startsWith("/__wrapper/")) return finish(404, "{\"error\":\"this app has no backend\"}");
      if (rel.endsWith("/")) rel += "index.html";
      let file: string;
      try { file = resolveInside(publicDir, `.${rel}`); } catch { return finish(404, "{\"error\":\"not found\"}"); }
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return finish(404, "{\"error\":\"not found\"}");
      res.writeHead(200, { ...headers, "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
      finish(200);
      if (req.method === "HEAD") res.end();
      else fs.createReadStream(file).pipe(res);
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve()); });
    log.write(`${new Date().toISOString()} static server on http://127.0.0.1:${port}/\n`);
    const instance: Instance = {
      appId, port, kind: "static", startedAt: new Date().toISOString(), url: `http://127.0.0.1:${port}/`, exited: false,
      stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => { log.end(); instance.exited = true; resolve(); }); })
    };
    return instance;
  }

  private async startSandboxed(appId: string, port: number, sourceDir: string, dataDir: string, logFile: string, secretEnv: Record<string, string>): Promise<Instance> {
    if (!this.options.sandboxAvailable()) throw new DeployRefusedError("this app has a backend and must run in the sandbox, but bubblewrap is unavailable; refusing to run it unsandboxed");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const args = ["--die-with-parent", "--new-session", "--unshare-all", "--share-net", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"];
    for (const p of ["/usr", "/bin", "/lib", "/lib64", "/etc/alternatives", "/etc/ssl", "/etc/ca-certificates", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/ld.so.cache"]) args.push("--ro-bind-try", p, p);
    args.push("--ro-bind", process.execPath, process.execPath, "--ro-bind", sourceDir, "/app", "--bind", dataDir, "/data", "--chdir", "/app");
    args.push("--", process.execPath, "--disable-warning=ExperimentalWarning", "--max-old-space-size=256", "/app/server.mjs");
    // A fresh environment: only what the app needs. Secrets go through env, never argv.
    const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", PORT: String(port), DATA_DIR: "/data", ...secretEnv };
    const out = fs.openSync(logFile, "a", 0o600);
    const child: ChildProcess = spawn("bwrap", args, { stdio: ["ignore", out, out], env, detached: false });
    fs.closeSync(out);
    let exited = false;
    child.once("exit", () => { exited = true; });
    const ready = await waitForPort(port, 8000, () => !exited);
    if (!ready) {
      child.kill("SIGKILL");
      const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").slice(-8).join("\n") : "";
      throw new DeployRefusedError(`app server did not start: ${tail.slice(-600)}`);
    }
    const instance: Instance = {
      appId, port, kind: "sandboxed", startedAt: new Date().toISOString(), url: `http://127.0.0.1:${port}/`, exited: false,
      stop: () => new Promise((resolve) => {
        if (exited) { instance.exited = true; return resolve(); }
        const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
        child.once("exit", () => { clearTimeout(timer); instance.exited = true; resolve(); });
        child.kill("SIGTERM");
      })
    };
    child.once("exit", () => { instance.exited = true; });
    return instance;
  }
}
