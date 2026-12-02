import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { SERVER_MJS } from "../src/generator/server-asset.ts";

// Regression test for the generated gateway's DNS-rebinding TOCTOU (issue
// #496): validation resolves the API hostname once, but the old code then
// called global fetch, which resolved it a second time. A changed answer
// redirected the request — with the API secret attached — to loopback.
//
// The test pins the validation answer to a TEST-NET address (203.0.113.1,
// RFC 5737: unroutable, and classified public by the gateway's own checks)
// and serves an "internal" server on 127.0.0.1 on the same port. The child
// process's fetch is wrapped (see dns-rebind-preload.mjs) so a second
// resolution would deliver the request to loopback, exactly as a rebound DNS
// answer would. The gateway must connect to the validated address instead,
// so the request fails closed (502) and the internal server is never hit.
//
// Note: there is no live decoy on the validated address on purpose —
// sandboxed environments intercept non-loopback TCP, so a decoy there could
// not be reached deterministically. The positive path (the gateway reaching
// its intended upstream) is covered by the api-native test, which uses a
// literal loopback apiBaseUrl.

const TARGET_HOST = "api.example.test";
// TEST-NET-3, classified public by the gateway's address checks.
const PINNED_IP = "203.0.113.1";

async function freePort(host: string): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, host, resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface HitServer {
  readonly hits: number;
  close: () => Promise<void>;
}

async function hitServer(host: string, port: number, body: string): Promise<HitServer> {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  return {
    get hits() { return hits; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}

async function waitForGateway(url: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      await res.text();
      if (res.status === 200) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`gateway did not come up at ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("Gateway: a rebound DNS answer cannot redirect the upstream request", async () => {
  const apiPort = await freePort("127.0.0.1");
  const gatewayPort = await freePort("127.0.0.1");
  const internal = await hitServer("127.0.0.1", apiPort, '{"marker":"internal-metadata-hit"}');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-rebind-test-"));
  let child: ChildProcess | null = null;
  let stderr = "";
  try {
    fs.mkdirSync(path.join(dir, "public"), { recursive: true });
    fs.writeFileSync(path.join(dir, "server.mjs"), SERVER_MJS);
    fs.writeFileSync(path.join(dir, "wrapper.manifest.json"), JSON.stringify({
      network: { allowedOrigins: [`http://${TARGET_HOST}:${apiPort}`] },
      database: { engine: "none" },
      target: { apiBaseUrl: `http://${TARGET_HOST}:${apiPort}`, operations: [{ id: "getThing", path: "/thing" }] },
      secrets: []
    }));
    fs.writeFileSync(path.join(dir, "public", "csp.txt"), "default-src 'self'");
    fs.writeFileSync(path.join(dir, "public", "index.html"), "<!doctype html><title>demo</title>");
    const preload = fileURLToPath(new URL("./dns-rebind-preload.mjs", import.meta.url));
    const env: Record<string, string | undefined> = {
      ...process.env,
      PORT: String(gatewayPort),
      REBIND_TARGET_HOST: TARGET_HOST,
      REBIND_PINNED_IP: PINNED_IP,
      REBIND_INTERNAL_PORT: String(apiPort)
    };
    for (const key of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "all_proxy", "NODE_USE_ENV_PROXY"]) delete env[key];
    child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", preload, path.join(dir, "server.mjs")],
      { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
    child.stdout?.on("data", () => {});
    await waitForGateway(`http://127.0.0.1:${gatewayPort}/`);
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/__wrapper/api/getThing`, { headers: { "x-wrapper-app": "1" } });
    const text = await res.text();
    // The validated address is unreachable, so the request must fail closed —
    // never succeed with the internal server's answer.
    assert.equal(res.status, 502, `gateway status (gateway stderr: ${stderr})`);
    assert.ok(!text.includes("internal-metadata-hit"), "the rebound answer must not reach the gateway response");
    assert.equal(internal.hits, 0, "the loopback internal server must never be reached");
  } finally {
    if (child) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child!.once("exit", resolve)),
        new Promise((resolve) => setTimeout(() => { child!.kill("SIGKILL"); resolve(null); }, 5000))
      ]);
    }
    await internal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
