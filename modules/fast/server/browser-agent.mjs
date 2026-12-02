import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isLoopbackAddress, isLoopbackHost } from "./auth.mjs";
import { BROWSER_ACT_ACTIONS, BROWSER_READ_ACTIONS } from "./browser-session.mjs";

export const BROWSER_AGENT_CAPABILITIES = Object.freeze(["browser.read", "browser.act"]);
export const BROWSER_AGENT_TOKEN_PREFIX = "dmba_";
export const DEFAULT_AGENT_TOKEN_TTL_MS = 30 * 60 * 1000;
export const MAX_AGENT_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_MANUAL_TOKEN_TTL_MS = 60 * 60 * 1000;
const MAX_LIVE_TOKENS = 64;
const MAX_BODY_BYTES = 64 * 1024;
const TOKEN_PATTERN = /^dmba_[0-9a-f]{64}$/;
const ACTION_CLASS = new Map([
  ...BROWSER_READ_ACTIONS.map(type => [type, "browser.read"]),
  ...BROWSER_ACT_ACTIONS.map(type => [type, "browser.act"])
]);

const AUDIT_PRESS_KEYS = new Set([
  "Enter", "Tab", "Backspace", "Delete", "Escape",
  "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown",
  "Home", "End", "PageUp", "PageDown"
]);

// Built-in decisions used when no workspace policy rule matches.
// Default-deny (AC-1): an agent browser action is allowed only by an
// explicit matching policy rule, never by the absence of one.
const DEFAULT_DECISIONS = Object.freeze({
  "browser.read": "deny",
  "browser.act": "deny"
});

function httpError(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function hashToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function capabilitiesForAccess(access) {
  if (access === "act") return ["browser.read", "browser.act"];
  if (access === "read") return ["browser.read"];
  return [];
}

/** The policy class of a browser action type: browser.read, browser.act or browser.evaluate (always denied). */
export function browserActionClass(type) {
  return ACTION_CLASS.get(typeof type === "string" ? type : "") || "browser.evaluate";
}

/**
 * Short-lived agent tokens for the browser MCP. Only a SHA-256 hash is kept,
 * in memory: a host restart revokes every token. Each token is bound to one
 * project, a capability set, an optional Agent Run and the issuing device.
 */
// An Agent Run with no device owns its sessions as that agent; it never shares a device's.
export function browserAgentOwner(record) {
  return record?.deviceId ? undefined : "agent:" + (record?.runId || record?.id);
}

// Revoking a token ends what it was doing, not just future requests.
export function bindBrowserAgentRevocation(tokens, getManager) {
  return tokens.onRevoke(record => {
    const manager = getManager();
    if (typeof manager?.revokeAgent !== "function") return;
    void Promise.resolve(manager.revokeAgent({
      projectId: record.projectId,
      agentId: browserAgentOwner(record) ?? null,
      deviceId: record.deviceId ?? null,
      tokenId: record.id
    })).catch(() => {});
  });
}

export function createBrowserAgentTokens({ now = Date.now, maxLive = MAX_LIVE_TOKENS } = {}) {
  const records = new Map();
  const listeners = new Set();

  function prune() {
    const current = now();
    for (const [hash, record] of records) {
      if (record.expiresAt <= current) {
        records.delete(hash);
        for (const listener of listeners) listener(record, "expired");
      }
    }
  }

  function issue({ projectId, capabilities, runId = null, deviceId = null, ttlMs = DEFAULT_AGENT_TOKEN_TTL_MS, label = "" } = {}) {
    prune();
    const project = String(projectId || "").trim();
    if (!project) throw httpError("A registered project is required", 400, "project_required");
    const caps = [...new Set((Array.isArray(capabilities) ? capabilities : []).map(String))];
    if (!caps.length || caps.some(cap => !BROWSER_AGENT_CAPABILITIES.includes(cap))) {
      throw httpError("Browser capabilities must be browser.read and/or browser.act", 400, "invalid_capabilities");
    }
    if (caps.includes("browser.act") && !caps.includes("browser.read")) caps.unshift("browser.read");
    const ttl = Math.min(Math.max(Math.floor(Number(ttlMs) || DEFAULT_AGENT_TOKEN_TTL_MS), 1000), MAX_AGENT_TOKEN_TTL_MS);
    if (records.size >= maxLive) throw httpError("Too many browser agent tokens are active", 429, "token_limit");
    const token = BROWSER_AGENT_TOKEN_PREFIX + randomBytes(32).toString("hex");
    const record = {
      id: randomUUID(),
      projectId: project,
      capabilities: Object.freeze(caps),
      runId: runId ? String(runId) : null,
      deviceId: deviceId ? String(deviceId) : null,
      label: String(label || "").slice(0, 80),
      issuedAt: now(),
      expiresAt: now() + ttl,
      sessionId: null,
      startedSessionId: null
    };
    records.set(hashToken(token), record);
    return { token, record: publicRecord(record) };
  }

  function verify(token) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
    prune();
    return records.get(hashToken(token)) || null;
  }

  function revokeWhere(predicate, reason) {
    let count = 0;
    for (const [hash, record] of records) {
      if (!predicate(record)) continue;
      records.delete(hash);
      count += 1;
      for (const listener of listeners) listener(record, reason);
    }
    return count;
  }

  function publicRecord(record) {
    return {
      id: record.id,
      projectId: record.projectId,
      capabilities: [...record.capabilities],
      runId: record.runId,
      label: record.label,
      issuedAt: record.issuedAt,
      expiresAt: record.expiresAt
    };
  }

  return {
    issue,
    verify,
    publicRecord,
    revoke: (id, reason = "revoked") => revokeWhere(record => record.id === id, reason),
    revokeRun: (runId, reason = "run_ended") => revokeWhere(record => record.runId === String(runId), reason),
    revokeDevice: (deviceId, reason = "device_revoked") => revokeWhere(record => record.deviceId === deviceId, reason),
    revokeProject: (projectId, reason = "project_changed") => revokeWhere(record => record.projectId === String(projectId), reason),
    revokeAll: (reason = "shutdown") => revokeWhere(() => true, reason),
    list: ({ deviceId } = {}) => {
      prune();
      return [...records.values()].filter(record => deviceId === undefined || record.deviceId === deviceId).map(publicRecord);
    },
    onRevoke(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get size() { prune(); return records.size; }
  };
}

// Paths can carry secrets. Keep structural information only.
function safePath(url) {
  if (typeof url !== "string" || url.length > 2048) return null;
  try {
    const parsed = new URL(url, "http://preview.invalid");
    return {
      segments: parsed.pathname.split("/").filter(Boolean).length,
      query: parsed.search.length > 1,
      fragment: parsed.hash.length > 1
    };
  } catch {
    return null;
  }
}

/**
 * The only action fields that reach the audit log.
 * Never record unknown action names, arbitrary keys, typed text,
 * selectors, URL paths, queries or fragments.
 */
export function auditActionDetail(action) {
  if (!action || typeof action !== "object" || Array.isArray(action)) return {};

  const type = typeof action.type === "string" && ACTION_CLASS.has(action.type)
    ? action.type
    : "invalid";

  switch (type) {
    case "navigate":
      return { type, target: safePath(action.url) };
    case "click":
      return {
        type,
        by: typeof action.selector === "string" && action.selector
          ? "selector"
          : "point"
      };
    case "type":
      return {
        type,
        length: typeof action.text === "string" ? action.text.length : 0
      };
    case "press":
      return {
        type,
        key: typeof action.key === "string" && AUDIT_PRESS_KEYS.has(action.key)
          ? action.key
          : "other"
      };
    case "scroll":
      return { type };
    default:
      return { type };
  }
}

/** Append-only JSONL audit of browser starts, stops, driver changes and actions (0600). */
export function createBrowserAudit({ filePath, now = Date.now, onError = () => {} } = {}) {
  let chain = Promise.resolve();
  const ALLOWED = ["actor", "event", "projectId", "sessionId", "deviceId", "tokenId", "runId", "capability", "decision", "ok", "code", "driverGeneration", "reason", "transport"];

  function record(entry = {}) {
    const line = { at: now() };

    for (const key of ALLOWED) {
      const value = entry[key];
      if (value === undefined || value === null) continue;

      if (typeof value === "string") {
        line[key] = value.slice(0, 120);
      } else if (
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
      ) {
        line[key] = value;
      }
    }

    if (entry.action) line.action = auditActionDetail(entry.action);
    if (!filePath) return Promise.resolve();

    chain = chain
      .then(async () => {
        await mkdir(join(filePath, ".."), { recursive: true, mode: 0o700 });
        await appendFile(filePath, JSON.stringify(line) + "\n", { mode: 0o600 });
      })
      .catch(error => {
        try { onError(error); } catch { /* The audit chain must remain usable. */ }
      });

    return chain;
  }

  return { record, flush: () => chain };
}

/**
 * Decides one agent browser action: token capability first, then workspace
 * policy rules (tool "browser", action "browser.read" | "browser.act").
 * Default-deny: without an explicit matching allow rule the action is
 * denied — a missing evaluator, a null policy result and a no-match result
 * all deny. "ask" cannot be answered by an agent, so it denies.
 */
export function decideBrowserAction({ record, type, decide }) {
  const capability = browserActionClass(type);

  if (capability === "browser.evaluate") {
    return {
      capability,
      decision: "deny",
      code: "action_denied",
      reason: "Arbitrary script evaluation and unknown actions are never allowed"
    };
  }

  if (!record.capabilities.includes(capability)) {
    return {
      capability,
      decision: "deny",
      code: "capability_denied",
      reason: `This agent token does not grant ${capability}`
    };
  }

  // Default-deny fallback: no explicit allow rule matched, so the action is
  // denied. The code and reason let callers and the audit log distinguish a
  // default denial from a rule-based one.
  const fallback = () => ({
    capability,
    decision: DEFAULT_DECISIONS[capability] || "deny",
    code: "policy_default_deny",
    reason: `No workspace policy rule allows ${capability}; agent browser actions are denied by default`
  });

  const invalid = () => ({
    capability,
    decision: "deny",
    code: "policy_invalid",
    reason: "Workspace policy returned an unrecognized decision"
  });

  // An absent optional evaluator cannot grant access: default-deny applies.
  // A supplied but invalid evaluator must not grant access either.
  if (decide == null) return fallback();
  if (typeof decide !== "function") return invalid();

  try {
    const policy = decide({
      tool: "browser",
      action: capability,
      mode: "agent"
    });

    // The legacy no-policy result: no rule decided, so default-deny applies.
    if (policy == null) return fallback();

    if (
      typeof policy !== "object" ||
      Array.isArray(policy)
    ) {
      return invalid();
    }

    const { decision, matched, ruleId } = policy;

    if (!["allow", "deny", "ask"].includes(decision)) {
      return invalid();
    }

    // An explicit denial always wins, even when the returned metadata is
    // contradictory. Do not interpret matched:false as permission.
    if (decision === "deny") {
      return {
        capability,
        decision: "deny",
        ruleId: typeof ruleId === "string" ? ruleId : undefined,
        code: "policy_denied",
        reason: `${capability} is denied by workspace policy`
      };
    }

    if (
      (matched !== undefined && typeof matched !== "boolean") ||
      (ruleId != null && typeof ruleId !== "string")
    ) {
      return invalid();
    }

    // createPolicyEngine() represents a real no-match as:
    // { decision: "ask", matched: false, ruleId: null }
    // No other decision is allowed to enter this fallback branch,
    // which denies by default (AC-1).
    if (matched === false) {
      if (decision === "ask" && ruleId == null) {
        return fallback();
      }

      // A contradictory ask is still denied, never allowed.
      if (decision === "ask") {
        return {
          capability,
          decision: "deny",
          ruleId,
          code: "approval_unavailable",
          reason: `${capability} requires approval, which agents cannot request`
        };
      }

      return invalid();
    }

    if (decision === "allow") {
      return {
        capability,
        decision: "allow",
        ruleId
      };
    }

    return {
      capability,
      decision: "deny",
      ruleId,
      code: "approval_unavailable",
      reason: `${capability} requires approval, which agents cannot request`
    };
  } catch {
    // Includes evaluator failures and failures while reading its result.
    // Never expose the evaluator's raw exception to the caller or audit.
    return {
      capability,
      decision: "deny",
      code: "policy_error",
      reason: "Workspace policy could not be evaluated"
    };
  }
}

function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw httpError("Request body is too large", 413, "body_too_large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value;
  } catch {
    throw httpError("Request body must be a JSON object", 400, "invalid_json");
  }
}

function bearerToken(req) {
  const match = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ""));
  return match ? match[1] : "";
}

/**
 * Agent requests come from a host-local MCP process, never a browser or a
 * reverse proxy: loopback peer and Host, no Origin, no forwarding headers.
 */
export function isHostLocalAgentRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackHost(req.headers.host)) return false;
  for (const header of ["origin", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "cookie"]) {
    if (req.headers[header] !== undefined) return false;
  }
  return true;
}

export const BROWSER_AGENT_PATH = "/api/browser/agent";

/**
 * /api/browser/agent routes for `devmoter browser-mcp`. Authenticated only by
 * a short-lived agent token (no owner password, no device cookie); every
 * request is scoped to the token's project and capabilities and audited.
 */
export async function handleBrowserAgentRequest(req, res, url, { manager, tokens, audit, decide } = {}) {
  const path = url.pathname;
  if (path !== BROWSER_AGENT_PATH && !path.startsWith(BROWSER_AGENT_PATH + "/")) return false;
  const log = entry => audit?.record({ actor: "agent", ...entry });
  try {
    if (!isHostLocalAgentRequest(req)) {
      sendJson(res, 403, { error: "Browser agent access is host-local only", code: "agent_not_local" });
      return true;
    }
    const token = bearerToken(req);
    const record = tokens.verify(token);
    if (!record) {
      sendJson(res, 401, { error: "A valid browser agent token is required", code: "agent_token_invalid" });
      return true;
    }

    // #163: a credential must still refer to the same live grant.
    // Never retain a successful authorization as a permanent decision.
    const assertTokenCurrent = () => {
      if (tokens.verify(token) !== record) {
        throw httpError("A valid browser agent token is required", 401, "agent_token_invalid");
      }
    };

    // The session manager invokes authorize before individual CDP commands,
    // when a queued action starts, and before returning the action result.
    // Throwing preserves the policy-specific status and error code.
    const assertActionAuthorized = type => {
      assertTokenCurrent();
      const decision = decideBrowserAction({ record, type, decide });
      if (decision.decision !== "allow") {
        throw httpError(decision.reason, 403, decision.code);
      }
      return true;
    };

    const base = { projectId: record.projectId, tokenId: record.id, runId: record.runId };
    const deviceId = record.deviceId ?? null;
    const agentId = browserAgentOwner(record);
    const owner = { deviceId, agentId };
    const current = () => {
      // Skip the synchronous browser-binary probe on the per-action path.
      const status = manager.status(record.projectId, { ...owner, capability: false });
      const session = status.session;
      if (session && record.sessionId && session.id !== record.sessionId) {
        record.sessionId = null;
        record.generation = null;
      }
      return { status, session };
    };
    const requireOpen = () => {
      const { session } = current();
      if (!session || !session.active) throw httpError("No browser session is open for this project; call browser_open first", 404, "session_not_open");
      record.sessionId = session.id;
      return session;
    };
    const view = session => ({
      projectId: record.projectId,
      capabilities: [...record.capabilities],
      expiresAt: record.expiresAt,
      session: session || null,
      agentDriving: Boolean(session && session.driver.holder === "agent" && record.generation === session.driver.generation)
    });

    if (req.method === "GET" && path === BROWSER_AGENT_PATH) {
      const { status, session } = current();
      sendJson(res, 200, { ...view(session), otherDeviceSession: status.otherDeviceSession });
      return true;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    const payload = await readJson(req);
    // The token may have been revoked while the body was arriving.
    assertTokenCurrent();

    if (path === BROWSER_AGENT_PATH + "/open") {
      const decision = decideBrowserAction({ record, type: "navigate", decide });
      if (decision.decision !== "allow") {
        log({ ...base, event: "open", capability: decision.capability, decision: "deny", code: decision.code });
        throw httpError(decision.reason, 403, decision.code);
      }
      let { session } = current();
      if (!session) {
        const started = await manager.start(record.projectId, { viewport: payload.viewport, ...owner, driver: "agent", tokenId: record.id });

        // #163: both the grant and policy can change while Chromium starts.
        // A newly created session must not be returned as authorized.
        try {
          assertActionAuthorized("navigate");
        } catch (error) {
          const reason = error.code === "agent_token_invalid" ? "agent_revoked" : "policy_changed";
          await manager.stop(started.session.id, reason, owner).catch(() => {});
          log({ ...base, event: "open", capability: decision.capability, decision: "deny", ok: false, code: error.code });
          throw error;
        }

        session = started.session;
        record.startedSessionId = session.id;
        record.generation = session.driver.generation;
        log({ ...base, event: "start", sessionId: session.id, decision: "allow", ok: true, driverGeneration: record.generation });
      } else if (session.driver.holder !== "user") {
        const driver = manager.acquireDriver(session.id, { holder: "agent", ...owner, tokenId: record.id });
        record.generation = driver.generation;
        session = manager.get(session.id, owner);
        log({ ...base, event: "driver_acquire", sessionId: session.id, decision: "allow", ok: true, driverGeneration: driver.generation });
      }
      record.sessionId = session.id;
      sendJson(res, 200, view(session));
      return true;
    }

    if (path === BROWSER_AGENT_PATH + "/driver") {
      const session = requireOpen();
      if (payload.op === "acquire") {
        const decision = decideBrowserAction({ record, type: "navigate", decide });
        if (decision.decision !== "allow") {
          log({ ...base, event: "driver_acquire", sessionId: session.id, capability: decision.capability, decision: "deny", code: decision.code });
          throw httpError(decision.reason, 403, decision.code);
        }
        try {
          const driver = manager.acquireDriver(session.id, { holder: "agent", ...owner, tokenId: record.id });
          record.generation = driver.generation;
          log({ ...base, event: "driver_acquire", sessionId: session.id, decision: "allow", ok: true, driverGeneration: driver.generation });
        } catch (error) {
          log({ ...base, event: "driver_acquire", sessionId: session.id, decision: "allow", ok: false, code: error?.code });
          throw error;
        }
      } else if (payload.op === "release") {
        manager.releaseDriver(session.id, { holder: "agent", generation: record.generation, ...owner });
        record.generation = null;
        log({ ...base, event: "driver_release", sessionId: session.id, ok: true });
      } else {
        throw httpError("Driver op must be acquire or release", 400, "invalid_driver");
      }
      sendJson(res, 200, view(manager.get(session.id, owner)));
      return true;
    }

    if (path === BROWSER_AGENT_PATH + "/actions") {
      const action = payload.action && typeof payload.action === "object" && !Array.isArray(payload.action) ? payload.action : {};
      const decision = decideBrowserAction({ record, type: action.type, decide });
      if (decision.decision !== "allow") {
        log({ ...base, event: "action", sessionId: record.sessionId, action, capability: decision.capability, decision: "deny", code: decision.code });
        throw httpError(decision.reason, 403, decision.code);
      }
      const session = requireOpen();
      try {
        // #163: re-evaluate the current policy at every existing guard
        // checkpoint, not merely when the HTTP request is admitted.
        const result = await manager.act(session.id, action, { holder: "agent", generation: record.generation ?? -1, ...owner, authorize: () => assertActionAuthorized(action.type) });

        // Defense in depth at the transport boundary. Never serialize
        // page content obtained under an authorization that has expired
        // or changed while manager.act was pending.
        assertActionAuthorized(action.type);

        // Chromium may return page-dependent error text. Do not copy it
        // into the persistent audit log (#156).
        const auditCode = result.ok === false
          ? result.error === "no_history_entry"
            ? "no_history_entry"
            : "action_failed"
          : undefined;

        log({
          ...base,
          event: "action",
          sessionId: session.id,
          action,
          capability: decision.capability,
          decision: "allow",
          ok: result.ok !== false,
          code: auditCode,
          driverGeneration: record.generation
        });


        if (Buffer.isBuffer(result.data)) result.data = result.data.toString("base64");
        sendJson(res, 200, result);
      } catch (error) {
        const authorizationDenied = [
          "agent_token_invalid",
          "action_denied",
          "capability_denied",
          "policy_denied",
          "approval_unavailable",
          "policy_invalid",
          "policy_error"
        ].includes(error?.code);
        log({ ...base, event: "action", sessionId: session.id, action, capability: decision.capability, decision: authorizationDenied ? "deny" : "allow", ok: false, code: error?.code || "action_failed" });
        throw error;
      }
      return true;
    }

    if (path === BROWSER_AGENT_PATH + "/close") {
      const { session } = current();
      let stopped = false;
      const ownsDriver = session && session.driver.holder === "agent" && record.generation === session.driver.generation;
      if (session && record.startedSessionId === session.id && (ownsDriver || session.driver.holder === null)) {
        await manager.stop(session.id, "agent_closed", owner);
        stopped = true;
      } else if (ownsDriver) {
        manager.releaseDriver(session.id, { holder: "agent", generation: record.generation, ...owner });
      }
      log({ ...base, event: "close", sessionId: session?.id, ok: true, reason: stopped ? "stopped" : "released" });
      record.sessionId = null;
      record.generation = null;
      sendJson(res, 200, { ok: true, stopped });
      return true;
    }

    sendJson(res, 404, { error: "Browser agent route not found" });
    return true;
  } catch (error) {
    const status = Number(error?.statusCode || error?.status || 500);
    sendJson(res, status >= 400 && status < 600 ? status : 500, {
      error: String(error?.message || "Browser agent request failed").slice(0, 300),
      code: error?.code || undefined
    });
    return true;
  }
}

/**
 * Issues tokens for Agent Runs and builds the Codex MCP server config that
 * points `devmoter browser-mcp` at a 0600 token file. The token is revoked
 * and the file deleted when the run ends.
 */
export function createBrowserAgentLauncher({ tokens, stateDir, baseUrl, cliPath, nodePath = process.execPath, enabled = () => true, isDeviceActive = null }) {
  const tokenDir = join(stateDir, "browser-agent-tokens");
  const files = new Map();
  const ready = rm(tokenDir, { recursive: true, force: true }).catch(() => {});

  tokens.onRevoke(record => {
    const file = files.get(record.id);
    if (!file) return;
    files.delete(record.id);
    void rm(file, { force: true }).catch(() => {});
  });

  async function forRun({ runId, projectId, access, deviceId = null, ttlMs = DEFAULT_AGENT_TOKEN_TTL_MS }) {
    const capabilities = capabilitiesForAccess(access);
    if (!capabilities.length || !baseUrl || !enabled()) return null;
    await ready;
    // A Run queued before its device was revoked must not get a token in that device's name.
    if (deviceId && isDeviceActive && !await isDeviceActive(deviceId)) return null;
    const { token, record } = tokens.issue({ projectId, capabilities, runId, deviceId, ttlMs, label: "agent-run" });
    const file = join(tokenDir, record.id + ".token");
    try {
      await mkdir(tokenDir, { recursive: true, mode: 0o700 });

      // #163: the Run or device may have been revoked during mkdir.
      if (!tokens.verify(token)) return null;

      await writeFile(file, token + "\n", { mode: 0o600, flag: "wx" });

      // A revoke listener may have run before the file was registered.
      // Re-check after writing and remove any stale credential file.
      files.set(record.id, file);
      if (!tokens.verify(token)) {
        files.delete(record.id);
        await rm(file, { force: true });
        return null;
      }
    } catch (error) {
      tokens.revoke(record.id);
      files.delete(record.id);
      throw error;
    }
    return {
      tokenId: record.id,
      capabilities: record.capabilities,
      config: {
        // Codex thread/start config overrides use dotted keys, like `codex -c`.
        "mcp_servers.devmoter_browser": {
          command: nodePath,
          args: [cliPath, "browser-mcp", "--url", baseUrl, "--token-file", file],
          startup_timeout_sec: 20,
          tool_timeout_sec: 60
        }
      }
    };
  }

  return {
    forRun,
    revokeRun: runId => tokens.revokeRun(runId),
    revokeAllRuns: () => {
      for (const record of tokens.list()) if (record.runId) tokens.revoke(record.id, "shutdown");
    }
  };
}

/** Client snippets for registering `devmoter browser-mcp` with a manually issued token. */
export function browserMcpClientConfig({ baseUrl, cliPath, nodePath = process.execPath }) {
  const args = [cliPath, "browser-mcp", "--url", baseUrl];
  return {
    env: "DEVMOTER_BROWSER_TOKEN",
    codex: { mcp_servers: { devmoter_browser: { command: nodePath, args, env: { DEVMOTER_BROWSER_TOKEN: "<token>" } } } },
    opencode: { mcp: { "devmoter-browser": { type: "local", command: [nodePath, ...args], environment: { DEVMOTER_BROWSER_TOKEN: "<token>" }, enabled: true } } }
  };
}
