import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { selectFastWorkspaceOrigin } from "./fast-workspace-origin.ts";
import { validateRuntimeConfig, type RuntimeConfig } from "./config.ts";

type Obj = Record<string, unknown>;
const record = (v: unknown): Obj => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("Unexpected Tailscale status format");
  return v as Obj;
};

export function planFastTailnet(config: RuntimeConfig, homeStatus: unknown, fastStatus: unknown): { origin: string; target: string } {
  const home = record(homeStatus), fast = record(fastStatus);
  const h = record(home.Self), f = record(fast.Self);
  if (home.BackendState !== "Running" || fast.BackendState !== "Running") throw new Error("Both Tailscale nodes must be registered and running");
  const host = (v: unknown) => typeof v === "string" ? v.toLowerCase().replace(/\.$/, "") : "";
  const a = host(h.DNSName), b = host(f.DNSName);
  if (!a.endsWith(".ts.net") || !b.endsWith(".ts.net") || a === b || !h.ID || !f.ID || h.ID === f.ID) throw new Error("FAST requires a distinct registered Tailscale node");
  const allowed = config.home.allowedHosts.value.split(",").map(host);
  if (!allowed.includes(a) || allowed.includes(b)) throw new Error("HOME allowed hosts must contain HOME but not FAST");
  if (!config.modules.fast.enabled.value || validateRuntimeConfig(config).some(x => x.severity === "error")) throw new Error("Runtime configuration is invalid or FAST is disabled");
  const origin = selectFastWorkspaceOrigin({
    fullUrl: "https://" + b, basicEnabled: "0", basicOrigin: "", homeHosts: config.home.allowedHosts.value,
    homeAuth: config.home.auth.value, securityEnabled: config.security.enabled.value,
    owner: config.settings.DEVMOTER_SECURITY_AGENT_SIGN_IN_USER?.value ?? ""
  });
  const existing = config.settings.DEVMOTER_HOME_FAST_FULL_URL?.value;
  if (existing && new URL(existing).origin !== origin) throw new Error("A different FAST public origin is already configured; change it explicitly first");
  return { origin, target: "http://127.0.0.1:" + config.modules.fast.port.value };
}

export function checkFastServe(value: unknown, origin: string, target: string): "empty" | "ready" {
  const s = record(value);
  // Do not overwrite another Serve mapping or accept an internet-facing endpoint.
  const funnel = s.AllowFunnel === undefined || s.AllowFunnel === null ? {} : record(s.AllowFunnel);
  if (Object.values(funnel).some(Boolean)) throw new Error("Funnel is enabled on the FAST node; refuse");
  const tcp = s.TCP == null ? {} : record(s.TCP);
  const web = s.Web == null ? {} : record(s.Web);
  if (Object.keys(s).some(k => !["TCP", "Web", "AllowFunnel", "Foreground", "Services"].includes(k))) throw new Error("Unknown Serve configuration; inspect manually");
  for (const k of ["Foreground", "Services"]) if (s[k] != null && Object.keys(record(s[k])).length) throw new Error("Other Serve configuration exists; refuse");
  if (!Object.keys(tcp).length && !Object.keys(web).length) return "empty";
  const authority = new URL(origin).hostname + ":443";
  const listener = record(tcp["443"]);
  const handlers = record(record(web[authority]).Handlers);
  const root = record(handlers["/"]);
  if (Object.keys(tcp).length !== 1 || Object.keys(web).length !== 1 || listener.HTTPS !== true ||
      Object.keys(listener).some(k => k !== "HTTPS") || Object.keys(handlers).length !== 1 ||
      Object.keys(root).some(k => k !== "Proxy") || root.Proxy !== target) throw new Error("FAST Serve endpoint differs; refuse to overwrite it");
  return "ready";
}

export function patchFastTailnetEnv(text: string, origin: string): string {
  const keys = new Set(["DEVMOTER_HOME_FAST_FULL_URL", "DEVMOTER_HOME_FAST_UI_EXPERIMENTAL", "DEVMOTER_HOME_FAST_UI_ORIGIN"]);
  const lines = text.split(/\r?\n/).filter(line => !keys.has(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1] ?? ""));
  return lines.join("\n").trimEnd() + "\nDEVMOTER_HOME_FAST_FULL_URL=" + origin + "\nDEVMOTER_HOME_FAST_UI_EXPERIMENTAL=0\nDEVMOTER_HOME_FAST_UI_ORIGIN=\n";
}

export function fastTailnetCommand(args: readonly string[], config: RuntimeConfig, io: { out(s: string): void; err(s: string): void }): number {
  try {
    const socket = args[0] ?? "";
    if (!path.isAbsolute(socket) || !lstatSync(socket).isSocket() || args.length > 2 || (args.length === 2 && args[1] !== "--apply")) throw new Error("Usage: devmoter fast-tailnet <absolute dedicated tailscaled socket> [--apply]");
    const run = (argv: string[]) => {
      const x = spawnSync("tailscale", argv, { encoding: "utf8", timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
      if (x.status !== 0 || x.error) throw new Error("Tailscale command failed; inspect the local daemon and permissions");
      return x.stdout;
    };
    const get = (argv: string[]) => JSON.parse(run(argv)) as unknown;
    const prefix = ["--socket=" + socket];
    const plan = planFastTailnet(config, get(["status", "--json"]), get([...prefix, "status", "--json"]));
    const serve = () => checkFastServe(get([...prefix, "serve", "status", "--json"]), plan.origin, plan.target);
    const state = serve();
    io.out("FAST HTTPS: " + plan.origin + " → " + plan.target + " (Serve: " + state + ")");
    if (!args.includes("--apply")) { io.out("Read-only check. Add --apply to configure this dedicated node and update the local env file."); return 0; }
    const info = lstatSync(config.envFile);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) throw new Error("Runtime env must be an owner-only regular file");
    const original = readFileSync(config.envFile, "utf8");
    // Only the explicitly selected, otherwise empty node is changed.
    if (state === "empty") run([...prefix, "serve", "--bg", "--https=443", plan.target]);
    if (serve() !== "ready") throw new Error("Serve endpoint verification failed");
    if (readFileSync(config.envFile, "utf8") !== original) throw new Error("Runtime env changed; refusing overwrite");
    const temp = config.envFile + ".fast-tailnet-" + randomBytes(8).toString("hex");
    try { writeFileSync(temp, patchFastTailnetEnv(original, plan.origin), { mode: 0o600, flag: "wx" }); renameSync(temp, config.envFile); }
    finally { try { unlinkSync(temp); } catch {} }
    io.out("Configuration saved. Run devmoter to regenerate units, then verify HOME and FAST on both devices. No services restarted.");
    return 0;
  } catch (error) { io.err(error instanceof Error ? error.message : "FAST Tailscale configuration failed"); return 1; }
}
