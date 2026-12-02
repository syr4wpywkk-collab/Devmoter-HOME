// ACP session lifecycle port from DevMoter's original Antigravity bridge.
// See docs/antigravity-port.md for provenance and the integration boundary.
import { EventEmitter } from "node:events";
import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";

const MAX_TEXT = 64 * 1024;
const MAX_PROMPT = 32 * 1024;
const CANCELLED = Object.freeze({ outcome: Object.freeze({ outcome: "cancelled" }) });

export function antigravityPermissionHandler({ method } = {}) {
  // No implicit approvals. All other client capabilities remain denied by ACP.
  return method === "session/request_permission" ? CANCELLED : undefined;
}

/**
 * A single-session controller for an injected ACP transport.
 * Not registered in the production runtime. The caller owns transport
 * provisioning, authenticated project resolution and upstream eligibility.
 * Never starts a CLI, reads credentials, or accepts a transport from HTTP.
 */
export class AntigravityBridge extends EventEmitter {
  #adapter;
  #upstreamId = null;
  #phase = "idle";
  #text = "";
  #stopReason = null;
  #id = randomUUID();
  #truncated = false;
  #update;
  #offline;

  constructor({ adapter } = {}) {
    super();
    if (!adapter || !["on", "off", "newSession", "prompt", "cancel", "close"]
      .every(key => typeof adapter[key] === "function")) {
      throw new TypeError("An explicit ACP transport is required");
    }
    this.#adapter = adapter;
    adapter.clientRequestHandler = antigravityPermissionHandler;
    this.#update = event => this.#onUpdate(event);
    this.#offline = () => {
      if (this.#phase !== "closed") this.#finish("failed", "transport_offline");
    };
    adapter.on("notification", this.#update);
    adapter.on("offline", this.#offline);
  }

  snapshot() {
    return {
      id: this.#id,
      phase: this.#phase,
      text: this.#text,
      truncated: this.#truncated,
      stopReason: this.#stopReason
    };
  }

  #publish() {
    this.emit("snapshot", this.snapshot());
  }

  #finish(phase, reason) {
    this.#phase = phase;
    this.#stopReason = reason;
    this.#publish();
  }

  async start({ cwd } = {}) {
    if (this.#phase !== "idle") throw new Error("Session already started");
    if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0")) {
      throw new Error("A trusted absolute project directory is required");
    }
    this.#finish("starting", null);
    try {
      const result = await this.#adapter.newSession({ cwd, mcpServers: [] });
      if (this.#phase !== "starting") throw new Error("Session interrupted");
      if (typeof result?.sessionId !== "string" || !result.sessionId ||
          result.sessionId.length > 512) throw new Error("Invalid ACP session");
      this.#upstreamId = result.sessionId;
      this.#finish("ready", null);
      return this.snapshot();
    } catch {
      if (this.#phase !== "closed") {
        this.close();
        this.#finish("failed", "session_start_failed");
      }
      throw new Error("ACP session could not be started");
    }
  }

  async send(content) {
    if (!["ready", "completed", "cancelled"].includes(this.#phase)) {
      throw new Error("Session is not ready");
    }
    if (typeof content !== "string" || !content.trim() ||
        Buffer.byteLength(content, "utf8") > MAX_PROMPT) {
      throw new Error("Invalid prompt");
    }
    this.#text = "";
    this.#truncated = false;
    this.#finish("running", null);
    try {
      const result = await this.#adapter.prompt(this.#upstreamId, content);
      if (!["running", "cancelling"].includes(this.#phase)) return this.snapshot();
      const reason = result?.stopReason;
      if (reason === "cancelled") this.#finish("cancelled", reason);
      else if (reason === "end_turn") this.#finish("completed", reason);
      else {
        // Unknown or incomplete results must not be presented as success.
        this.close();
        this.#finish("failed", "incomplete_turn");
      }
      return this.snapshot();
    } catch {
      if (this.#phase !== "closed") {
        this.close();
        this.#finish("failed", "prompt_failed");
      }
      throw new Error("ACP prompt failed");
    }
  }

  async interrupt() {
    if (this.#phase !== "running") return this.snapshot();
    this.#finish("cancelling", null);
    try {
      await this.#adapter.cancel(this.#upstreamId);
    } catch {
      if (this.#phase !== "closed") {
        this.close();
        this.#finish("failed", "cancel_failed");
      }
      throw new Error("ACP cancellation failed");
    }
    return this.snapshot();
  }

  close() {
    if (this.#phase === "closed") return this.snapshot();
    this.#phase = "closed";
    this.#upstreamId = null;
    this.#adapter.off("notification", this.#update);
    this.#adapter.off("offline", this.#offline);
    try { this.#adapter.close(); } catch { /* closed locally regardless */ }
    this.#publish();
    return this.snapshot();
  }

  #onUpdate({ method, params } = {}) {
    if (method !== "session/update" || !this.#upstreamId ||
        params?.sessionId !== this.#upstreamId ||
        !["running", "cancelling"].includes(this.#phase)) return;
    const update = params.update;
    if (update?.sessionUpdate !== "agent_message_chunk" ||
        update.content?.type !== "text" || typeof update.content.text !== "string") return;
    const remaining = MAX_TEXT - this.#text.length;
    if (update.content.text.length > remaining) this.#truncated = true;
    this.#text += update.content.text.slice(0, remaining);
    this.#publish();
  }
}
