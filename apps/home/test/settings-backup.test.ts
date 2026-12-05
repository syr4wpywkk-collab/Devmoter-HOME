import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createModuleRegistry } from "@devmoter/module-registry";
import { createHomeApi } from "../server/api.ts";

async function withApiServer(
  stateDir: string,
  fn: (call: (method: string, reqPath: string, body?: unknown) => Promise<{ status: number; body: string }>) => Promise<void>
): Promise<void> {
  const api = createHomeApi({
    root: stateDir,
    version: "0.1.0-test",
    registry: createModuleRegistry([]),
    env: { DEVMOTER_HOME_STATE_DIR: stateDir },
    bind: { host: "127.0.0.1", port: 0 },
    now: () => new Date("2026-12-05T12:00:00.000Z")
  });
  const server = createServer((req, res) => {
    void api.handle(req, res).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end("not-found");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const call = (method: string, reqPath: string, body?: unknown) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: addr.port,
          method,
          path: reqPath,
          headers: payload ? { "content-type": "application/json" } : undefined
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        }
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });

  try {
    await fn(call);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("settings preferences persist on server and reject invalid payloads (#465)", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "home-465-prefs-"));
  try {
    await withApiServer(stateDir, async (call) => {
      const initial = await call("GET", "/api/home/v1/settings/preferences");
      assert.equal(initial.status, 200);
      assert.deepEqual(JSON.parse(initial.body), {
        preferences: null,
        persisted: false,
        updatedAt: null
      });

      const invalid = await call("PUT", "/api/home/v1/settings/preferences", {
        theme: "neon",
        locale: "ja",
        sidebarCollapsed: false
      });
      assert.equal(invalid.status, 400);

      const saved = await call("PUT", "/api/home/v1/settings/preferences", {
        theme: "dark",
        locale: "en",
        sidebarCollapsed: true
      });
      assert.equal(saved.status, 200);
      const savedJson = JSON.parse(saved.body);
      assert.equal(savedJson.persisted, true);
      assert.deepEqual(savedJson.preferences, {
        theme: "dark",
        locale: "en",
        sidebarCollapsed: true
      });
    });

    // Re-open with a fresh server instance against the same stateDir.
    await withApiServer(stateDir, async (call) => {
      const reloaded = await call("GET", "/api/home/v1/settings/preferences");
      assert.equal(reloaded.status, 200);
      const reloadedJson = JSON.parse(reloaded.body);
      assert.equal(reloadedJson.persisted, true);
      assert.deepEqual(reloadedJson.preferences, {
        theme: "dark",
        locale: "en",
        sidebarCollapsed: true
      });
    });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("local backup can be enabled, executed, and reports last result (#465)", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "home-465-backup-"));
  try {
    await withApiServer(stateDir, async (call) => {
      const initial = await call("GET", "/api/home/v1/settings/backup");
      assert.equal(initial.status, 200);
      assert.equal(JSON.parse(initial.body).enabled, false);
      assert.equal(JSON.parse(initial.body).lastStatus, "idle");

      const blockedRun = await call("POST", "/api/home/v1/settings/backup/run");
      assert.equal(blockedRun.status, 409);

      const enabled = await call("PUT", "/api/home/v1/settings/backup", { enabled: true });
      assert.equal(enabled.status, 200);
      assert.equal(JSON.parse(enabled.body).enabled, true);

      const run = await call("POST", "/api/home/v1/settings/backup/run");
      assert.equal(run.status, 200);
      const runJson = JSON.parse(run.body);
      assert.equal(runJson.enabled, true);
      assert.equal(runJson.lastStatus, "success");
      assert.equal(runJson.lastRunAt, "2026-12-05T12:00:00.000Z");
      assert.ok(typeof runJson.lastBackupFile === "string" && runJson.lastBackupFile.startsWith("backup-"));
      assert.ok(typeof runJson.lastBackupSizeBytes === "number" && runJson.lastBackupSizeBytes > 0);

      const backupContent = JSON.parse(readFileSync(path.join(stateDir, "backups", runJson.lastBackupFile), "utf8"));
      assert.equal(backupContent.version, "0.1.0-test");
      assert.equal(backupContent.createdAt, "2026-12-05T12:00:00.000Z");
    });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
