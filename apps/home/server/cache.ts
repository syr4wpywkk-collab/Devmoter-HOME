/** Small in-flight coalescing TTL cache used for module state. It never stores response bodies beyond the validated snapshots produced by the loader. */
export class TtlCache<T> {
  #entry: { at: number; value: Promise<T> } | null = null;
  readonly #ttlMs: number;
  readonly #loader: () => Promise<T>;
  readonly #now: () => Date;

  constructor(ttlMs: number, loader: () => Promise<T>, now: () => Date = () => new Date()) {
    this.#ttlMs = ttlMs;
    this.#loader = loader;
    this.#now = now;
  }

  get(): Promise<T> {
    const at = this.#now().getTime();
    if (!this.#entry || at < this.#entry.at || at - this.#entry.at >= this.#ttlMs) {
      const value = this.#loader();
      this.#entry = { at, value };
      value.catch(() => {
        if (this.#entry?.value === value) this.#entry = null;
      });
    }
    return this.#entry.value;
  }

  clear(): void {
    this.#entry = null;
  }
}
