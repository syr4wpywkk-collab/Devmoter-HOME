import { execFileSync } from "node:child_process";
import { access, readdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_ROOTS = ["src", "server", "test", "scripts", "public", "cli", "e2e", "sdk"];
const textExtensions = new Set([".ts", ".mts", ".mjs", ".js", ".css", ".html", ".json", ".webmanifest", ".svg"]);
const syntaxExtensions = new Set([".mjs", ".js"]);
export const DEFAULT_FILES = ["server.mjs", "vite.config.ts"];

async function walk(dir, files) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(path, files);
      continue;
    }
    if (entry.isFile() && textExtensions.has(extname(entry.name))) files.push(path);
  }
}

export async function runLint({
  cwd = process.cwd(),
  roots = DEFAULT_ROOTS,
  initialFiles = DEFAULT_FILES,
  checkManifest = true,
} = {}) {
  const files = initialFiles.map((f) => join(cwd, f));
  for (const root of roots) await walk(join(cwd, root), files);

  const uniqueFiles = [...new Set(files)].sort();
  const failures = [];
  for (const file of uniqueFiles) {
    let content;
    try {
      content = await readFile(file, "utf8");
    } catch {
      // initialFiles might not exist in minimal test fixtures
      continue;
    }
    if (/^(<{7}|={7}|>{7})/m.test(content)) {
      failures.push(`${file}: unresolved merge-conflict marker`);
    }
    if (content.includes("\0")) {
      failures.push(`${file}: contains NUL byte`);
    }

    if (syntaxExtensions.has(extname(file))) {
      try {
        execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
      } catch (error) {
        failures.push(`${file}: JavaScript syntax check failed\n${error.stderr?.toString() || error.message}`);
      }
    }
  }

  if (checkManifest) {
    const manifestPath = join(cwd, "public/manifest.webmanifest");
    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
      if (icons.length === 0) failures.push("public/manifest.webmanifest: icons must not be empty");
      for (const icon of icons) {
        const src = String(icon?.src || "");
        if (!src.startsWith("/") || src.includes("..")) {
          failures.push(`public/manifest.webmanifest: invalid icon src ${src || "(empty)"}`);
          continue;
        }
        try {
          await access(join(cwd, "public", src.slice(1)));
        } catch {
          failures.push(`public/manifest.webmanifest: missing icon asset ${src}`);
        }
      }
    } catch (error) {
      failures.push(`public/manifest.webmanifest: invalid manifest (${error.message})`);
    }
  }

  return { checkedCount: uniqueFiles.length, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { checkedCount, failures } = await runLint();
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
  console.log(`lint: checked ${checkedCount} source files`);
}
