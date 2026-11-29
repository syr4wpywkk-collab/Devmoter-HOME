import { randomUUID } from "node:crypto";
import type { SystemEvent } from "@devmoter/contracts";

/** In-memory ring buffer of HOME's own events. Only fixed codes and ids, never upstream text. */
export class EventLog {
  readonly #events: SystemEvent[] = [];
  readonly #limit: number;
  readonly #now: () => Date;

  constructor(limit = 50, now: () => Date = () => new Date()) {
    this.#limit = limit;
    this.#now = now;
  }

  add(event: Omit<SystemEvent, "id" | "at">): SystemEvent {
    const entry: SystemEvent = { id: randomUUID(), at: this.#now().toISOString(), ...event };
    this.#events.unshift(entry);
    this.#events.length = Math.min(this.#events.length, this.#limit);
    return entry;
  }

  list(): SystemEvent[] {
    return this.#events.map((event) => ({ ...event }));
  }
}
