import { spawn } from "node:child_process";
import { detectHost } from "./host.ts";

export interface SandboxLimits {
  timeoutMs: number;
  /** Address-space cap (prlimit --as). 0 = unset: V8 reserves several GB of virtual memory up front, so Node commands cap their heap with --max-old-space-size instead. */
  memoryBytes: number;
  cpuSeconds: number;
  maxOutputBytes: number;
  maxFileBytes: number;
}

export const DEFAULT_LIMITS: SandboxLimits = { timeoutMs: 60_000, memoryBytes: 0, cpuSeconds: 60, maxOutputBytes: 256 * 1024, maxFileBytes: 64 * 1024 * 1024 };

export interface SandboxResult {
  ran: boolean;
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  refusedReason: string | null;
}

export class SandboxUnavailableError extends Error {}

export interface SandboxOptions {
  /** Mount the work directory writable (default read-only). */
  writableWork?: boolean;
  /** Keep the host network (dependency downloads). Default: no network. */
  shareNet?: boolean;
  /** Extra host paths mounted read-only at the same path. */
  roBinds?: string[];
  /** Extra host paths mounted writable at the same path (caches). */
  rwBinds?: string[];
  /** Environment for the command (the host environment is never inherited). */
  env?: Record<string, string>;
}

/**
 * Run a command inside bubblewrap: no network, no host home, the work directory
 * read-only, a private /tmp, and CPU/memory/process limits. Refuses (never falls
 * back to plain host execution) when the sandbox cannot start. Environment is
 * cleared, so no secrets reach the process.
 */
export function runSandboxed(command: string, args: string[], workDir: string, limits: SandboxLimits = DEFAULT_LIMITS, options: SandboxOptions = {}): Promise<SandboxResult> {
  const host = detectHost();
  if (!host.sandbox.bubblewrap) return Promise.resolve({ ran: false, exitCode: null, timedOut: false, output: "", refusedReason: `sandbox unavailable: ${host.sandbox.reason}` });
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", ...options.env };
  const bwrap = ["--die-with-parent", "--new-session", "--unshare-all", ...(options.shareNet ? ["--share-net"] : []), "--clearenv",
    ...Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v]), "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"];
  const etc = options.shareNet ? ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/ca-certificates", "/etc/java-17-openjdk", "/etc/java-21-openjdk"] : [];
  for (const p of ["/usr", "/bin", "/lib", "/lib64", "/etc/alternatives", "/etc/ssl", "/etc/ld.so.cache", ...etc]) bwrap.push("--ro-bind-try", p, p);
  bwrap.push("--ro-bind-try", process.execPath, process.execPath);
  for (const p of options.roBinds ?? []) bwrap.push("--ro-bind", p, p);
  for (const p of options.rwBinds ?? []) bwrap.push("--bind", p, p);
  bwrap.push(options.writableWork ? "--bind" : "--ro-bind", workDir, "/work", "--chdir", "/work");
  const inner = host.sandbox.prlimit
    ? ["prlimit", ...(limits.memoryBytes > 0 ? [`--as=${limits.memoryBytes}`] : []), `--cpu=${limits.cpuSeconds}`, `--fsize=${limits.maxFileBytes}`, "--", command, ...args]
    : [command, ...args];
  return new Promise((resolvePromise) => {
    const child = spawn("bwrap", [...bwrap, "--", ...inner], { stdio: ["ignore", "pipe", "pipe"], env: {} });
    let output = "";
    let timedOut = false;
    // Keep the tail: build tools print the failure at the end.
    const take = (chunk: Buffer) => { output += chunk.toString("utf8"); if (output.length > limits.maxOutputBytes) output = output.slice(-limits.maxOutputBytes); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, limits.timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ ran: true, exitCode: code, timedOut, output, refusedReason: null });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ ran: false, exitCode: null, timedOut: false, output: "", refusedReason: `sandbox failed to start: ${error.message}` });
    });
  });
}
