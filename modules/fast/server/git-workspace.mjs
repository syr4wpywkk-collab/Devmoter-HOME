import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { readHandle, withOpenFile } from "./safe-file.mjs";

const execFileAsync = promisify(execFile);
const DEFAULT_FILE_LIMIT = 100;
const MAX_FILE_LIMIT = 200;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_DIFF_LINES = 2400;

async function runGit(cwd, args, { allowFailure = false, maxBuffer = 4 * 1024 * 1024 } = {}) {
  try {
    const result = await execFileAsync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer,
      timeout: 15_000,
      windowsHide: true
    });
    return { ok: true, stdout: result.stdout || "", stderr: result.stderr || "" };
  } catch (error) {
    if (error?.killed || error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
    if (allowFailure) {
      return {
        ok: false,
        stdout: typeof error?.stdout === "string" ? error.stdout : "",
        stderr: typeof error?.stderr === "string" ? error.stderr : "",
        code: error?.code ?? null
      };
    }
    throw error;
  }
}

function splitZero(value) {
  return String(value || "").split("\0").filter(Boolean);
}

function quoteDiffPath(path) {
  const raw = String(path);
  const escaped = raw.replace(/["\\\x00-\x1f\x7f]/g, char => {
    if (char === "\\") return "\\\\";
    if (char === "\"") return "\\\"";
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    if (char === "\t") return "\\t";
    return "\\" + char.charCodeAt(0).toString(8).padStart(3, "0");
  });
  return escaped === raw && !/\s/.test(raw) ? raw : `"${escaped}"`;
}

function safeRelativePath(root, input) {
  const inputPath = String(input || "");
  const raw = process.platform === "win32" ? inputPath.replaceAll("\\", "/") : inputPath;
  if (!raw || raw.includes("\0") || isAbsolute(raw)) throw new Error("Invalid Git path");
  const target = resolve(root, raw);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Git path must stay inside the active project");
  }
  return process.platform === "win32" ? rel.split("\\").join("/") : rel;
}

async function isGitRepository(projectPath) {
  const probe = await runGit(projectPath, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
  return probe.ok && probe.stdout.trim() === "true";
}

async function branchName(projectPath) {
  const symbolic = await runGit(projectPath, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true });
  if (symbolic.ok && symbolic.stdout.trim()) return symbolic.stdout.trim();
  const detached = await runGit(projectPath, ["rev-parse", "--short", "HEAD"], { allowFailure: true });
  return detached.ok && detached.stdout.trim() ? "detached@" + detached.stdout.trim() : "unknown";
}

async function upstreamCounts(projectPath) {
  const result = await runGit(projectPath, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { allowFailure: true });
  if (!result.ok) return { ahead: null, behind: null, upstream: null };
  const parts = result.stdout.trim().split(/\s+/).map(Number);
  const upstream = await runGit(projectPath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { allowFailure: true });
  return {
    ahead: Number.isFinite(parts[0]) ? parts[0] : 0,
    behind: Number.isFinite(parts[1]) ? parts[1] : 0,
    upstream: upstream.ok ? upstream.stdout.trim() || null : null
  };
}

async function nameSet(projectPath, args) {
  const result = await runGit(projectPath, args);
  return new Set(splitZero(result.stdout));
}

function statusFor(path, sets, details) {
  const labels = [];
  const detail = details?.get(path);
  if (sets.conflicts.has(path)) labels.push("conflict");
  if (detail?.kind === "renamed") labels.push("renamed");
  else if (detail?.kind === "deleted") labels.push("deleted");
  else if (detail?.kind === "added") labels.push("added");
  if (sets.staged.has(path) && !labels.includes("renamed") && !labels.includes("deleted") && !labels.includes("added")) labels.push("staged");
  if (sets.modified.has(path) && !labels.length) labels.push("modified");
  if (sets.untracked.has(path)) labels.push("untracked");
  return labels;
}

async function collectSets(projectPath) {
  const [staged, modified, untracked, conflicts] = await Promise.all([
    nameSet(projectPath, ["diff", "--cached", "--relative", "--name-only", "-z", "--", "."]),
    nameSet(projectPath, ["diff", "--relative", "--name-only", "-z", "--", "."]),
    nameSet(projectPath, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]),
    nameSet(projectPath, ["diff", "--relative", "--name-only", "--diff-filter=U", "-z", "--", "."])
  ]);
  return { staged, modified, untracked, conflicts };
}

function zeroTokens(output) {
  const tokens = output.split("\0");
  if (tokens[tokens.length - 1] === "") tokens.pop();
  return tokens;
}

function parseNameStatusZero(output) {
  const tokens = zeroTokens(output);
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const status = tokens[index];
    if (!status) continue;
    const code = status[0];
    if (code === "R" || code === "C") {
      const originalPath = tokens[index + 1];
      const path = tokens[index + 2];
      index += 2;
      if (!originalPath || !path) continue;
      entries.push({ status, path, originalPath });
    } else {
      const path = tokens[index + 1];
      index += 1;
      if (!path) continue;
      entries.push({ status, path, originalPath: null });
    }
  }
  return entries;
}

function parseNumstatZero(output) {
  const tokens = zeroTokens(output);
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const parts = tokens[index].split("\t");
    if (parts.length < 3) continue;
    const addRaw = parts.shift();
    const delRaw = parts.shift();
    let path = parts.join("\t");
    let originalPath = null;
    if (!path) {
      originalPath = tokens[index + 1] || null;
      path = tokens[index + 2] || "";
      index += 2;
    }
    if (!path) continue;
    entries.push({
      path,
      originalPath,
      additions: addRaw === "-" ? null : Number(addRaw),
      deletions: delRaw === "-" ? null : Number(delRaw),
      binary: addRaw === "-" || delRaw === "-"
    });
  }
  return entries;
}

async function diffDetailMap(projectPath) {
  const [names, stats] = await Promise.all([
    runGit(projectPath, ["diff", "--relative", "--name-status", "-z", "--find-renames", "HEAD", "--", "."], { allowFailure: true }),
    runGit(projectPath, ["diff", "--relative", "--numstat", "-z", "--find-renames", "HEAD", "--", "."], { allowFailure: true })
  ]);
  const map = new Map();
  if (stats.ok) {
    for (const stat of parseNumstatZero(stats.stdout)) {
      map.set(stat.path, stat);
    }
  }
  if (names.ok) {
    for (const entry of parseNameStatusZero(names.stdout)) {
      const existing = map.get(entry.path) || {};
      const kind = entry.status[0] === "R" ? "renamed"
        : entry.status[0] === "D" ? "deleted"
          : entry.status[0] === "A" ? "added"
            : "modified";
      map.set(entry.path, {
        ...existing,
        path: entry.path,
        originalPath: entry.originalPath || existing.originalPath || null,
        kind
      });
    }
  }
  return map;
}

export async function getGitStatus(projectPath) {
  const root = resolve(projectPath);
  if (!await isGitRepository(root)) {
    return {
      isGit: false,
      branch: null,
      upstream: null,
      ahead: null,
      behind: null,
      staged: 0,
      modified: 0,
      untracked: 0,
      conflicts: 0
    };
  }

  const [branch, upstream, sets] = await Promise.all([
    branchName(root),
    upstreamCounts(root),
    collectSets(root)
  ]);

  return {
    isGit: true,
    branch,
    upstream: upstream.upstream,
    ahead: upstream.ahead,
    behind: upstream.behind,
    staged: sets.staged.size,
    modified: sets.modified.size,
    untracked: sets.untracked.size,
    conflicts: sets.conflicts.size
  };
}

export async function listChangedFiles(projectPath, { limit = DEFAULT_FILE_LIMIT, offset = 0 } = {}) {
  const root = resolve(projectPath);
  if (!await isGitRepository(root)) {
    return { isGit: false, files: [], total: 0, limit: 0, offset: 0, hasMore: false };
  }

  const boundedLimit = Math.max(1, Math.min(MAX_FILE_LIMIT, Number(limit) || DEFAULT_FILE_LIMIT));
  const boundedOffset = Math.max(0, Number(offset) || 0);
  const [sets, details] = await Promise.all([collectSets(root), diffDetailMap(root)]);
  const paths = [...new Set([
    ...sets.conflicts,
    ...sets.staged,
    ...sets.modified,
    ...sets.untracked,
    ...details.keys()
  ])].sort((a, b) => a.localeCompare(b));

  const files = paths.slice(boundedOffset, boundedOffset + boundedLimit).map(path => {
    const detail = details.get(path) || {};
    return {
      path,
      originalPath: detail.originalPath || null,
      status: statusFor(path, sets, details),
      additions: detail.additions ?? null,
      deletions: detail.deletions ?? null,
      binary: Boolean(detail.binary)
    };
  });

  return {
    isGit: true,
    files,
    total: paths.length,
    limit: boundedLimit,
    offset: boundedOffset,
    hasMore: boundedOffset + files.length < paths.length
  };
}

function boundDiff(text) {
  const bytes = Buffer.byteLength(text, "utf8");
  const lines = text.split("\n");
  const tooManyLines = lines.length > MAX_DIFF_LINES;
  const tooManyBytes = bytes > MAX_DIFF_BYTES;
  if (!tooManyLines && !tooManyBytes) return { diff: text, truncated: false };

  let output = "";
  let lineCount = 0;
  for (const line of lines) {
    const candidate = output + line + "\n";
    if (lineCount >= MAX_DIFF_LINES || Buffer.byteLength(candidate, "utf8") > MAX_DIFF_BYTES) break;
    output = candidate;
    lineCount += 1;
  }
  output += "\n[DevMoter: diff truncated for safe mobile rendering]\n";
  return { diff: output, truncated: true };
}

async function untrackedDiff(projectPath, path) {
  const root = await realpath(projectPath);
  const full = resolve(root, path);
  const oldPath = quoteDiffPath("a/" + path);
  const newPath = quoteDiffPath("b/" + path);
  const diffHeader = "diff --git " + oldPath + " " + newPath;
  let content;
  try {
    const lexical = relative(root, full);
    if (!lexical || lexical.startsWith("..") || isAbsolute(lexical)) {
      throw new Error("Untracked path escapes the active project");
    }
    const actual = await realpath(full);
    const actualRelative = relative(root, actual);
    // Same path as requested: no symlink anywhere below the project root.
    if (actualRelative !== lexical) {
      throw new Error("Untracked path is not a regular file inside the active project");
    }
    const read = await withOpenFile(actual, { noFollow: true }, async (handle, info) => {
      if (!info.isFile() || info.size > MAX_DIFF_BYTES) return null;
      return readHandle(handle, MAX_DIFF_BYTES);
    });
    if (read === null) {
      return { text: diffHeader + "\nnew file mode 100644\nUntracked file is too large or not a regular file\n", binary: false };
    }
    content = read;
  } catch {
    return { text: diffHeader + "\nnew file mode 100644\nBinary or unreadable untracked file\n", binary: false };
  }
  if (content.subarray(0, Math.min(content.length, 8000)).includes(0)) {
    return { text: diffHeader + "\nnew file mode 100644\nBinary file\n", binary: true };
  }

  const normalized = content.toString("utf8").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const endsWithNewline = normalized.endsWith("\n");
  if (endsWithNewline || normalized.length === 0) lines.pop();
  const header = [
    diffHeader,
    "new file mode 100644",
    "--- /dev/null",
    "+++ " + newPath
  ];
  if (!lines.length) return { text: header.join("\n") + "\n", binary: false };
  const body = lines.map(line => "+" + line).join("\n");
  const missingNewlineNotice = endsWithNewline ? "" : "\\ No newline at end of file\n";
  return {
    text: [...header, "@@ -0,0 +1," + lines.length + " @@", body].join("\n") +
      "\n" + missingNewlineNotice,
    binary: false
  };
}

export async function getFileDiff(projectPath, inputPath, { scope = "all" } = {}) {
  const root = resolve(projectPath);
  if (!await isGitRepository(root)) {
    return { isGit: false, path: null, diff: "", truncated: false, scope };
  }

  const path = safeRelativePath(root, inputPath);
  const [sets, details] = await Promise.all([collectSets(root), diffDetailMap(root)]);
  const detail = details.get(path);
  let text = "";
  let binary = Boolean(detail?.binary);

  if (sets.untracked.has(path)) {
    const untracked = await untrackedDiff(root, path);
    text = untracked.text;
    binary = untracked.binary;
  } else {
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--relative", "--unified=3", "--find-renames"];
    if (scope === "staged") args.push("--cached");
    else args.push("HEAD");
    // Rename detection needs both sides in scope: with only the new path
    // git cannot see the deleted original and renders a plain new-file diff.
    if (detail?.originalPath && detail.originalPath !== path) {
      args.push("--", ":(literal)" + detail.originalPath, ":(literal)" + path);
    } else {
      args.push("--", ":(literal)" + path);
    }
    const result = await runGit(root, args, { maxBuffer: 8 * 1024 * 1024 });
    text = result.stdout || "";
  }

  const bounded = boundDiff(text);
  return {
    isGit: true,
    path,
    originalPath: detail?.originalPath || null,
    scope: scope === "staged" ? "staged" : "all",
    diff: bounded.diff,
    truncated: bounded.truncated,
    binary,
    status: statusFor(path, sets, details)
  };
}
