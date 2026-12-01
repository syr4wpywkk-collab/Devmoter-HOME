import { closeSync, mkdtempSync, openSync, readSync, fstatSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export interface MergeStep {
  ref: string;
  status: "merged" | "conflict" | "error";
  conflicts: string[];
  message: string | null;
}

export interface IntegrationMergeReport {
  schemaVersion: 1;
  generatedAt: string;
  repository: string;
  base: string;
  worktree: string;
  kept: boolean;
  steps: MergeStep[];
  verification: {
    command: string | null;
    exitCode: number | null;
    outputTail: string;
  };
  ok: boolean;
}

export interface MergeCheckOptions {
  repository: string;
  base: string;
  refs: string[];
  command?: string | null;
  keep?: boolean;
  tempDir?: string;
}

function runGit(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function tail(text: string, maxChars = 6000): string {
  return text.length <= maxChars ? text : text.slice(-maxChars);
}

export function checkIntegrationMerge(options: MergeCheckOptions): IntegrationMergeReport {
  const repository = path.resolve(options.repository);
  const worktree = mkdtempSync(path.join(options.tempDir ? path.resolve(options.tempDir) : tmpdir(), "devmoter-integration-merge-"));
  const steps: MergeStep[] = [];
  let kept = options.keep ?? false;
  let worktreeCreated = false;
  let verification: IntegrationMergeReport["verification"] = { command: options.command ?? null, exitCode: null, outputTail: "" };

  try {
    const add = runGit(repository, ["worktree", "add", "--detach", worktree, options.base]);
    if (add.status !== 0) {
      steps.push({ ref: options.base, status: "error", conflicts: [], message: tail(`${add.stdout}\n${add.stderr}`.trim(), 1000) });
      return finish(repository, worktree, options.base, steps, verification, false, kept);
    }
    worktreeCreated = true;

    let mergeFailed = false;
    for (const ref of options.refs) {
      if (mergeFailed) {
        steps.push({ ref, status: "error", conflicts: [], message: "not attempted after an earlier merge failure" });
        continue;
      }
      const merge = runGit(worktree, ["merge", "--no-edit", ref]);
      if (merge.status === 0) {
        steps.push({ ref, status: "merged", conflicts: [], message: null });
        continue;
      }
      const conflicts = runGit(worktree, ["diff", "--name-only", "--diff-filter=U"]).stdout.split(/\r?\n/).filter(Boolean);
      runGit(worktree, ["merge", "--abort"]);
      steps.push({ ref, status: conflicts.length ? "conflict" : "error", conflicts, message: tail(`${merge.stdout}\n${merge.stderr}`.trim(), 1200) || null });
      mergeFailed = true;
    }

    const merged = steps.every((step) => step.status === "merged");
    if (merged && options.command) {
      // Use a private file rather than spawnSync's small in-memory output buffer.
      const log = path.join(worktree, ".devmoter-qa-verification.log");
      const fd = openSync(log, "wx+", 0o600);
      try {
        const result = spawnSync(options.command, { cwd: worktree, shell: true, stdio: ["ignore", fd, fd], env: { ...process.env, CI: "1" }, timeout: 20 * 60 * 1000 });
        const length = fstatSync(fd).size;
        const buffer = Buffer.alloc(Math.min(length, 24000));
        const bytes = readSync(fd, buffer, 0, buffer.length, Math.max(0, length - buffer.length));
        verification = {
          command: options.command,
          exitCode: result.status ?? 1,
          outputTail: tail(buffer.subarray(0, bytes).toString("utf8").trim())
        };
      } finally {
        closeSync(fd);
        unlinkSync(log);
      }
    }
    return finish(repository, worktree, options.base, steps, verification, merged && (verification.command === null || verification.exitCode === 0), kept, worktreeCreated);
  } catch (error) {
    steps.push({ ref: options.base, status: "error", conflicts: [], message: error instanceof Error ? error.message : String(error) });
    return finish(repository, worktree, options.base, steps, verification, false, kept, worktreeCreated);
  }
}

function finish(
  repository: string,
  worktree: string,
  base: string,
  steps: MergeStep[],
  verification: IntegrationMergeReport["verification"],
  ok: boolean,
  keep: boolean,
  worktreeCreated = false
): IntegrationMergeReport {
  if (!keep && worktreeCreated) runGit(repository, ["worktree", "remove", "--force", worktree]);
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    repository,
    base,
    worktree,
    kept: keep,
    steps,
    verification,
    ok
  };
}

export function formatMergeMarkdown(report: IntegrationMergeReport): string {
  const lines = [
    "# Integration merge check",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Repository: \`${report.repository}\``,
    `- Base: \`${report.base}\``,
    `- Result: ${report.ok ? "mergeable" : "not mergeable/verified"}`,
    `- Temporary worktree: ${report.kept ? `kept at \`${report.worktree}\`` : "removed"}`,
    "",
    "## Merge steps",
    ""
  ];
  for (const step of report.steps) {
    lines.push(`- ${step.ref}: **${step.status}**${step.message ? ` — ${step.message}` : ""}`);
    for (const conflict of step.conflicts) lines.push(`  - conflict: \`${conflict}\``);
  }
  lines.push("", "## Verification", "");
  if (!report.verification.command) lines.push("No verification command was requested.");
  else {
    lines.push(`- Command: \`${report.verification.command}\``);
    lines.push(`- Exit code: ${report.verification.exitCode ?? "not run"}`);
    if (report.verification.outputTail) {
      lines.push("", "```text", report.verification.outputTail, "```");
    }
  }
  lines.push("");
  return lines.join("\n");
}
