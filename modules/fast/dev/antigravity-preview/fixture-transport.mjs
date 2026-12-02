// In-process synthetic ACP transport. No subprocess, network, credentials,
// provider model identifiers, or external service use.
import { EventEmitter } from "node:events";
import { MODELS } from "./history.mjs";

export class FixtureTransport extends EventEmitter {
  #model;
  #active = null;
  #closed = false;
  constructor(model) {
    super();
    if (!MODELS.some(item => item.id === model)) throw new Error("Unknown fixture model");
    this.#model = model;
  }
  async newSession() {
    if (this.#closed) throw new Error("Fixture closed");
    return { sessionId: "fixture-preview" };
  }
  async prompt(sessionId) {
    if (sessionId !== "fixture-preview" || this.#closed || this.#active) {
      throw new Error("Fixture unavailable");
    }
    const label = MODELS.find(item => item.id === this.#model).label;
    const chunks = ["【模擬応答】", label + " を選択しました。", "実際のAIへの通信はありません。"];
    return new Promise(resolve => {
      const active = { timer: null, resolve };
      this.#active = active;
      let index = 0;
      active.timer = setInterval(() => {
        if (this.#active !== active) return;
        if (index >= chunks.length) {
          this.#finish("end_turn");
          return;
        }
        this.emit("notification", { method: "session/update", params: {
          sessionId, update: { sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: chunks[index++] } }
        } });
      }, 220);
    });
  }
  cancel(sessionId) {
    if (sessionId === "fixture-preview") this.#finish("cancelled");
  }
  #finish(reason) {
    if (!this.#active) return;
    const { timer, resolve } = this.#active;
    this.#active = null;
    clearInterval(timer);
    resolve({ stopReason: reason });
  }
  close() {
    this.#closed = true;
    this.#finish("cancelled");
  }
}
