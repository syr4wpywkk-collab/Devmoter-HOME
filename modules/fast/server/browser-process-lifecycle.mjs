import { readdirSync, readFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/** Read process table entries from `/proc` for descendant and orphan tracking. */
export function readProcessTable(procDir = "/proc") {
  let names;
  try { names = readdirSync(procDir); } catch { return null; }
  const table = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(join(procDir, name, "stat"), "utf8");
      const end = stat.lastIndexOf(")");
      if (end < 0) continue;
      const fields = stat.slice(end + 2).split(" ");
      let cmdline = "";
      try { cmdline = readFileSync(join(procDir, name, "cmdline"), "utf8"); } catch { /* Kernel thread or exited. */ }
      table.push({ pid: Number(name), ppid: Number(fields[1]), startTime: fields[19], cmdline });
    } catch {
      // The process exited while the table was being read.
    }
  }
  return table;
}

/** Check whether a PID is currently alive. */
export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Every descendant of `rootPid` (pid + start time, so a reused pid is never killed). */
export function processDescendants(rootPid, table) {
  if (!Number.isSafeInteger(rootPid) || !Array.isArray(table)) return [];
  const children = new Map();
  for (const entry of table) {
    if (!children.has(entry.ppid)) children.set(entry.ppid, []);
    children.get(entry.ppid).push(entry);
  }
  const result = [];
  const queue = [rootPid];
  while (queue.length) {
    for (const entry of children.get(queue.shift()) || []) {
      result.push({ pid: entry.pid, startTime: entry.startTime });
      queue.push(entry.pid);
    }
  }
  return result;
}

/**
 * Manages Chromium process tree termination, profile retention when processes
 * survive SIGKILL, and orphan reclamation on server restart.
 */
export function createBrowserProcessLifecycle({
  profilesDir,
  listProcesses = readProcessTable,
  killProcess = (pid, signal) => process.kill(pid, signal),
  isProcessAlive = processAlive,
  retainedProfiles = new Map()
}) {
  function alive({ pid, startTime }) {
    const table = listProcesses();
    if (!table) return false;
    return table.some(entry => entry.pid === pid && entry.startTime === startTime);
  }

  // Renderer and zygote processes can outlive the browser process, so the
  // tree captured before shutdown is killed and checked again.
  async function killSurvivors(tree) {
    let survivors = tree.filter(alive);
    if (!survivors.length) return [];
    for (const entry of survivors) {
      try { killProcess(entry.pid, "SIGKILL"); } catch { /* Already gone. */ }
    }
    for (let attempt = 0; attempt < 10 && survivors.length; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 50));
      survivors = survivors.filter(alive);
    }
    return survivors;
  }

  // Retries deletion of profiles whose Chromium was still alive at stop.
  async function retryRetainedProfiles() {
    for (const [profileDir, retained] of [...retainedProfiles]) {
      if (!retained.exited) {
        try { retained.child?.kill?.("SIGKILL"); } catch { /* Already gone. */ }
        continue;
      }
      retained.tree = await killSurvivors(retained.tree);
      if (retained.tree.length) continue;
      await rm(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
      retainedProfiles.delete(profileDir);
    }
  }

  // A previous server instance may have left Chromium processes and profiles
  // behind (crash, SIGKILL). They are killed and deleted before any start.
  // Profiles are named after the server pid that owns them, so a second
  // server started on the same config dir leaves a live server's browsers alone.
  const profilePrefix = join(profilesDir, "remote-");
  const ownedByLiveServer = name => {
    const owner = Number(/^remote-(\d+)-/.exec(name)?.[1]);
    return Number.isInteger(owner) && owner > 0 && owner !== process.pid && isProcessAlive(owner);
  };

  async function reclaimOrphans() {
    const table = listProcesses() || [];
    const orphans = table.filter(entry => String(entry.cmdline || "").split("\0").some(arg => {
      if (!arg.startsWith("--user-data-dir=" + profilePrefix)) return false;
      return !ownedByLiveServer(arg.slice("--user-data-dir=".length + profilesDir.length + 1).split("/")[0]);
    }));
    const survivors = await killSurvivors(orphans.map(({ pid, startTime }) => ({ pid, startTime })));
    let names = [];
    try { names = await readdir(profilesDir); } catch { /* No profiles yet. */ }
    const busy = new Set(survivors.map(entry => table.find(row => row.pid === entry.pid)?.cmdline || ""));
    let removed = 0;
    for (const name of names) {
      if (!name.startsWith("remote-") || ownedByLiveServer(name)) continue;
      const dir = join(profilesDir, name);
      if ([...busy].some(cmdline => cmdline.includes("--user-data-dir=" + dir))) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      removed += 1;
    }
    return { killed: orphans.length - survivors.length, survivors: survivors.length, removedProfiles: removed };
  }

  return {
    alive,
    killSurvivors,
    retryRetainedProfiles,
    reclaimOrphans
  };
}
