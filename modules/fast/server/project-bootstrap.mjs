import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

// The registry's existing normalizer remains the authority for allowed paths.
export async function resolveBootstrapProjectPaths({
  openCodeDirectory, codexDirectory, installDirectory, normalizeProjectPath
}) {
  const install = await realpath(installDirectory).catch(() => resolve(installDirectory));
  const result = [];
  for (const configured of [openCodeDirectory, codexDirectory]) {
    if (!configured) continue;
    try {
      const actual = await normalizeProjectPath(configured);
      if (actual !== install && !result.includes(actual)) result.push(actual);
    } catch {
      // Invalid, inaccessible, or out-of-home paths remain unregistered.
    }
  }
  return result;
}

// API ordering only: existing registry entries and saved user choices are not
// rewritten. The client already prefers a valid explicitly saved project ID.
export async function prioritizeDefaultProject(projects, directory) {
  const preferred = await realpath(directory).catch(() => null);
  const index = projects.findIndex(project => project.available !== false && project.path === preferred);
  if (index <= 0) return projects;
  return [projects[index], ...projects.slice(0, index), ...projects.slice(index + 1)];
}
