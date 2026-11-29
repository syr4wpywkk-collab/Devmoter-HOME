import { statfs } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import os from "node:os";
import type { Metric, SystemMetrics } from "@devmoter/contracts";

interface CpuSample {
  idle: number;
  total: number;
}

function sampleCpu(): CpuSample | null {
  const cpus = os.cpus();
  if (cpus.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { idle, total };
}

export function percent(used: number, total: number): number {
  if (!(total > 0)) return 0;
  return Math.min(100, Math.max(0, Math.round((used / total) * 1000) / 10));
}

/** MemAvailable from /proc/meminfo is what Linux can hand out; os.freemem() undercounts reclaimable cache. */
export function parseMemAvailable(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
  return match ? Number(match[1]) * 1024 : null;
}

export class MetricsCollector {
  #previous: CpuSample | null = sampleCpu();
  readonly #storagePath: string;

  constructor(storagePath: string) {
    this.#storagePath = storagePath;
  }

  cpu(): Metric {
    const current = sampleCpu();
    if (!current) return { state: "unavailable", reason: "unsupported" };
    const previous = this.#previous;
    this.#previous = current;
    const totalDelta = previous ? current.total - previous.total : 0;
    if (!previous || totalDelta <= 0) return { state: "unavailable", reason: "sampling" };
    return { state: "ok", percent: percent(totalDelta - (current.idle - previous.idle), totalDelta) };
  }

  async memory(): Promise<Metric> {
    const total = os.totalmem();
    if (!(total > 0)) return { state: "unavailable", reason: "unsupported" };
    let available = os.freemem();
    if (process.platform === "linux") {
      try {
        available = parseMemAvailable(await readFile("/proc/meminfo", "utf8")) ?? available;
      } catch {
        // Fall back to os.freemem().
      }
    }
    const used = total - available;
    return { state: "ok", percent: percent(used, total), usedBytes: used, totalBytes: total };
  }

  async storage(): Promise<Metric> {
    try {
      const stats = await statfs(this.#storagePath);
      const total = stats.blocks * stats.bsize;
      const used = total - stats.bavail * stats.bsize;
      if (!(total > 0)) return { state: "unavailable", reason: "unsupported" };
      return { state: "ok", percent: percent(used, total), usedBytes: used, totalBytes: total };
    } catch {
      return { state: "unavailable", reason: "error" };
    }
  }

  async collect(): Promise<SystemMetrics> {
    const [memory, storage] = await Promise.all([this.memory(), this.storage()]);
    return { cpu: this.cpu(), memory, storage };
  }
}
