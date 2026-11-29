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

/**
 * Run a command inside bubblewrap: no network, no host home, the work directory
 * read-only, a private /tmp, and CPU/memory/process limits. Refuses (never falls
 * back to plain host execution) when the sandbox cannot start. Environment is
 * cleared, so no secrets reach the process.
 */
export function runSandboxed(command: string, args: string[], workDir: string, limits: SandboxLimits = DEFAULT_LIMITS): Promise<SandboxResult> {
  const host = detectHost();
  if (!host.sandbox.bubblewrap) return Promise.resolve({ ran: false, exitCode: null, timedOut: false, output: "", refusedReason: `sandbox unavailable: ${host.sandbox.reason}` });
  const bwrap = ["--die-with-parent", "--new-session", "--unshare-all", "--clearenv", "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--setenv", "HOME", "/tmp",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"];
  for (const p of ["/usr", "/bin", "/lib", "/lib64", "/etc/alternatives", "/etc/ssl", "/etc/ld.so.cache"]) bwrap.push("--ro-bind-try", p, p);
  bwrap.push("--ro-bind-try", process.execPath, process.execPath);
  bwrap.push("--ro-bind", workDir, "/work", "--chdir", "/work");
  const inner = host.sandbox.prlimit
    ? ["prlimit", ...(limits.memoryBytes > 0 ? [`--as=${limits.memoryBytes}`] : []), `--cpu=${limits.cpuSeconds}`, `--fsize=${limits.maxFileBytes}`, "--", command, ...args]
    : [command, ...args];
  return new Promise((resolvePromise) => {
    const child = spawn("bwrap", [...bwrap, "--", ...inner], { stdio: ["ignore", "pipe", "pipe"], env: {} });
    let output = "";
    let timedOut = false;
    const take = (chunk: Buffer) => { if (output.length < limits.maxOutputBytes) output += chunk.toString("utf8").slice(0, limits.maxOutputBytes - output.length); };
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
