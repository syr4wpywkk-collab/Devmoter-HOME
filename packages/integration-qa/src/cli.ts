#!/usr/bin/env node
import { open, readFile } from "node:fs/promises";
import { isModuleIntegrationManifest } from "@devmoter/contracts";
import { catalogModules } from "@devmoter/module-registry";
import path from "node:path";
import { auditIntegrationRepository, formatAuditMarkdown } from "./static-audit.ts";
import { formatLiveMarkdown, liveReportHasBlockingFailures, probeIntegrationModules, type LiveProbeInput } from "./live-probe.ts";
import { checkIntegrationMerge, formatMergeMarkdown } from "./merge-check.ts";

function usage(): string {
  return `Usage:
  node packages/integration-qa/src/cli.ts audit [--root DIR] [--require-manifests] [--format json|markdown]
  node packages/integration-qa/src/cli.ts probe --module ID=URL [--module ID=URL ...] [--root DIR] [--service-token-file FILE] [--require-live] [--format json|markdown]
  node packages/integration-qa/src/cli.ts merge-check --base REF --ref REF [--ref REF ...] [--command CMD] [--temp-dir DIR] [--keep] [--format json|markdown]

The audit validates module-owned manifests against contract v1, registry drift,
dependency versions, provenance, duplicate-source inventory, architecture inventory
and secret-shaped literals on integration surfaces. Missing adoption is a warning
unless --require-manifests is set; existing malformed contract data is then blocking.

The probe checks canonical health/readiness/capabilities/summary endpoints on
loopback. Auth-required is evidence of an authentication boundary when no token is
supplied. Token values are never printed.
`;
}

function optionValue(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] ?? null : null;
}

async function readToken(file: string | null): Promise<string | null> {
  if (!file) return null;
  try {
    const handle = await open(file, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 4096) return null;
      const buffer = Buffer.alloc(4097);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 4096) return null;
      const token = buffer.subarray(0, bytesRead).toString("utf8").trim();
      return /^[\x21-\x7e]{1,512}$/.test(token) ? token : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    console.log(usage());
    return command ? 0 : 2;
  }
  const format = optionValue(args, "--format") ?? "markdown";
  if (format !== "json" && format !== "markdown") {
    console.error("--format must be json or markdown");
    return 2;
  }

  if (command === "audit") {
    const report = await auditIntegrationRepository({
      root: path.resolve(optionValue(args, "--root") ?? "."),
      requireManifests: args.includes("--require-manifests")
    });
    console.log(format === "json" ? JSON.stringify(report, null, 2) : formatAuditMarkdown(report));
    return report.counts.blocker > 0 ? 1 : 0;
  }

  if (command === "probe") {
    const modules: LiveProbeInput[] = [];
    const tokenFile = optionValue(args, "--service-token-file");
    const token = await readToken(tokenFile);
    if (args.includes("--service-token-file") && token === null) {
      console.error("Explicit service token file is missing, unreadable, empty or invalid");
      return 2;
    }
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] !== "--module") continue;
      const value = args[index + 1];
      const equals = value?.indexOf("=") ?? -1;
      if (!value || equals <= 0) {
        console.error("--module must have the form ID=URL");
        return 2;
      }
      const id = value.slice(0, equals);
      const definition = catalogModules.find(module => module.id === id);
      let manifest: LiveProbeInput["manifest"];
      if (definition) {
        try {
          const root = path.resolve(optionValue(args, "--root") ?? ".");
          const parsed: unknown = JSON.parse(await readFile(path.join(root, definition.directory, "devmoter.module.json"), "utf8"));
          if (!isModuleIntegrationManifest(parsed) || parsed.id !== id || parsed.kind !== "service") throw new Error("invalid manifest");
          manifest = parsed;
        } catch {
          console.error(`No valid service manifest for ${id}; run the static audit first`);
          return 2;
        }
      }
      modules.push({ id, baseUrl: value.slice(equals + 1), serviceToken: token, ...(manifest ? { manifest } : {}) });
    }
    if (modules.length === 0) {
      console.error("probe needs at least one --module ID=URL");
      return 2;
    }
    const report = await probeIntegrationModules(modules);
    console.log(format === "json" ? JSON.stringify(report, null, 2) : formatLiveMarkdown(report));
    return liveReportHasBlockingFailures(report, args.includes("--require-live"), token !== null) ? 1 : 0;
  }

  if (command === "merge-check") {
    const refs: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === "--ref" && args[index + 1]) refs.push(args[index + 1] as string);
    }
    const base = optionValue(args, "--base");
    if (!base || refs.length === 0) {
      console.error("merge-check needs --base and at least one --ref");
      return 2;
    }
    const report = checkIntegrationMerge({
      repository: path.resolve(optionValue(args, "--root") ?? "."),
      base,
      refs,
      command: optionValue(args, "--command"),
      tempDir: optionValue(args, "--temp-dir") ?? undefined,
      keep: args.includes("--keep")
    });
    console.log(format === "json" ? JSON.stringify(report, null, 2) : formatMergeMarkdown(report));
    return report.ok ? 0 : 1;
  }

  console.error(`unknown command: ${command}\n${usage()}`);
  return 2;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
