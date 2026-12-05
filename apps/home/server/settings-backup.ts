import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Locale } from "@devmoter/contracts";
import { sendJson } from "./http.ts";

export type ThemePreference = "system" | "light" | "dark";

export interface ServerPreferences {
  theme: ThemePreference;
  locale: Locale;
  sidebarCollapsed: boolean;
}

export interface PreferencesResponse {
  preferences: ServerPreferences | null;
  persisted: boolean;
  updatedAt: string | null;
}

export interface BackupStatus {
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: "idle" | "success" | "error";
  lastBackupFile: string | null;
  lastBackupSizeBytes: number | null;
  lastError: string | null;
}

interface StoredPreferences {
  preferences: ServerPreferences;
  updatedAt: string;
}

const MAX_BODY_BYTES = 16 * 1024;

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error("body-too-large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as unknown;
}

function parsePreferencesPayload(body: unknown): ServerPreferences | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record.theme !== "system" && record.theme !== "light" && record.theme !== "dark") return null;
  if (record.locale !== "ja" && record.locale !== "en") return null;
  if (typeof record.sidebarCollapsed !== "boolean") return null;
  return {
    theme: record.theme,
    locale: record.locale,
    sidebarCollapsed: record.sidebarCollapsed
  };
}

function defaultBackupStatus(): BackupStatus {
  return {
    enabled: false,
    lastRunAt: null,
    lastStatus: "idle",
    lastBackupFile: null,
    lastBackupSizeBytes: null,
    lastError: null
  };
}

export interface SettingsBackupStore {
  handle(req: IncomingMessage, res: ServerResponse, subpath: string): Promise<void>;
}

export function createSettingsBackupStore(options: {
  stateDir: string;
  version: string;
  now?: () => Date;
}): SettingsBackupStore {
  const now = options.now ?? (() => new Date());
  const prefsPath = path.join(options.stateDir, "preferences.json");
  const backupStatePath = path.join(options.stateDir, "backup-state.json");
  const backupsDir = path.join(options.stateDir, "backups");

  async function readPreferences(): Promise<PreferencesResponse> {
    try {
      const raw = await readFile(prefsPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredPreferences>;
      const valid = parsePreferencesPayload(parsed.preferences);
      if (valid) {
        return {
          preferences: valid,
          persisted: true,
          updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null
        };
      }
    } catch {
      // File may not exist yet or be unreadable.
    }
    return { preferences: null, persisted: false, updatedAt: null };
  }

  async function writePreferences(preferences: ServerPreferences): Promise<PreferencesResponse> {
    const updatedAt = now().toISOString();
    await mkdir(options.stateDir, { recursive: true });
    const payload: StoredPreferences = { preferences, updatedAt };
    await writeFile(prefsPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return { preferences, persisted: true, updatedAt };
  }

  async function readBackupStatus(): Promise<BackupStatus> {
    try {
      const raw = await readFile(backupStatePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<BackupStatus>;
      return {
        enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : false,
        lastRunAt: typeof parsed.lastRunAt === "string" ? parsed.lastRunAt : null,
        lastStatus: parsed.lastStatus === "success" || parsed.lastStatus === "error" ? parsed.lastStatus : "idle",
        lastBackupFile: typeof parsed.lastBackupFile === "string" ? parsed.lastBackupFile : null,
        lastBackupSizeBytes: typeof parsed.lastBackupSizeBytes === "number" ? parsed.lastBackupSizeBytes : null,
        lastError: typeof parsed.lastError === "string" ? parsed.lastError : null
      };
    } catch {
      return defaultBackupStatus();
    }
  }

  async function writeBackupStatus(status: BackupStatus): Promise<void> {
    await mkdir(options.stateDir, { recursive: true });
    await writeFile(backupStatePath, JSON.stringify(status, null, 2) + "\n", "utf8");
  }

  async function handle(req: IncomingMessage, res: ServerResponse, subpath: string): Promise<void> {
    const method = req.method ?? "GET";

    if (subpath === "/preferences") {
      if (method === "GET" || method === "HEAD") {
        sendJson(res, 200, await readPreferences());
        return;
      }
      if (method === "PUT" || method === "POST") {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: "invalid-json" });
          return;
        }
        const valid = parsePreferencesPayload(body);
        if (!valid) {
          sendJson(res, 400, { error: "invalid-preferences" });
          return;
        }
        sendJson(res, 200, await writePreferences(valid));
        return;
      }
      res.setHeader("Allow", "GET, HEAD, PUT, POST");
      sendJson(res, 405, { error: "method-not-allowed" });
      return;
    }

    if (subpath === "/backup") {
      if (method === "GET" || method === "HEAD") {
        sendJson(res, 200, await readBackupStatus());
        return;
      }
      if (method === "PUT" || method === "POST") {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: "invalid-json" });
          return;
        }
        if (!body || typeof body !== "object" || typeof (body as Record<string, unknown>).enabled !== "boolean") {
          sendJson(res, 400, { error: "invalid-backup-config" });
          return;
        }
        const current = await readBackupStatus();
        const next: BackupStatus = {
          ...current,
          enabled: (body as Record<string, unknown>).enabled as boolean
        };
        await writeBackupStatus(next);
        sendJson(res, 200, next);
        return;
      }
      res.setHeader("Allow", "GET, HEAD, PUT, POST");
      sendJson(res, 405, { error: "method-not-allowed" });
      return;
    }

    if (subpath === "/backup/run") {
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { error: "method-not-allowed" });
        return;
      }
      const current = await readBackupStatus();
      if (!current.enabled) {
        sendJson(res, 409, { error: "backup-disabled" });
        return;
      }
      const timestamp = now().toISOString();
      const safeStamp = timestamp.replace(/[:.]/g, "-");
      const filename = `backup-${safeStamp}.json`;
      try {
        const prefs = await readPreferences();
        const snapshot = {
          createdAt: timestamp,
          version: options.version,
          preferences: prefs.preferences,
          note: "Local metadata backup (excludes secret keys and credentials)"
        };
        const content = JSON.stringify(snapshot, null, 2) + "\n";
        await mkdir(backupsDir, { recursive: true });
        await writeFile(path.join(backupsDir, filename), content, "utf8");
        const next: BackupStatus = {
          enabled: true,
          lastRunAt: timestamp,
          lastStatus: "success",
          lastBackupFile: filename,
          lastBackupSizeBytes: Buffer.byteLength(content, "utf8"),
          lastError: null
        };
        await writeBackupStatus(next);
        sendJson(res, 200, next);
      } catch (err) {
        const next: BackupStatus = {
          ...current,
          lastRunAt: timestamp,
          lastStatus: "error",
          lastError: err instanceof Error ? err.message : "backup-failed"
        };
        await writeBackupStatus(next);
        sendJson(res, 500, next);
      }
      return;
    }

    sendJson(res, 404, { error: "not-found" });
  }

  return { handle };
}
