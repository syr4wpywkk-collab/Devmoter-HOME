import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createProjectIndex } from "../server/project-index.mjs";

test("project index stays local, excludes sensitive/vendor files, supports rebuild/search/map/delete", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-"));
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  try {
    await mkdir(join(projectRoot, "src"), { recursive: true });
    await mkdir(join(projectRoot, "node_modules", "pkg"), { recursive: true });
    await writeFile(
      join(projectRoot, "src", "app.ts"),
      "export function helloWorld() {\n  return 'hello index';\n}\n",
      "utf8"
    );
    await writeFile(join(projectRoot, "README.md"), "# Local project\nSearchable docs\n", "utf8");
    await writeFile(join(projectRoot, ".env"), "SECRET=do-not-index\n", "utf8");
    await writeFile(join(projectRoot, "node_modules", "pkg", "index.js"), "vendor secret phrase\n", "utf8");

    const project = { id: "p1", name: "Demo", path: projectRoot };
    const index = createProjectIndex({
      stateDir,
      resolveProject: async id => {
        assert.equal(id, project.id);
        return project;
      }
    });

    const first = await index.rebuild(project.id);
    assert.equal(first.files, 2);
    assert.equal(first.reusedFiles, 0);
    assert.ok(first.skipped.some(item => item.path === ".env"));
    assert.ok(first.skipped.some(item => item.path === "node_modules"));

    const search = await index.search(project.id, "helloWorld");
    assert.equal(search.results[0].path, "src/app.ts");
    assert.equal(search.results[0].line, 1);
    assert.match(search.results[0].snippet, /helloWorld/);

    const noSecret = await index.search(project.id, "do-not-index");
    assert.equal(noSecret.results.length, 0);

    const map = await index.repoMap(project.id);
    assert.ok(map.symbols.some(symbol => symbol.name === "helloWorld"));
    assert.ok(map.directories.some(directory => directory.path === "src"));

    const second = await index.rebuild(project.id);
    assert.equal(second.reusedFiles, 2);

    const status = await index.status(project.id);
    assert.equal(status.ready, true);
    assert.equal(status.files, 2);

    await index.remove(project.id);
    assert.deepEqual(await index.status(project.id), { ready: false, projectId: project.id });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project index honors additional user excludes", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-exclude-"));
  const projectRoot = join(root, "project");
  try {
    await mkdir(join(projectRoot, "src"), { recursive: true });
    await mkdir(join(projectRoot, "private"), { recursive: true });
    await writeFile(join(projectRoot, "src", "ok.ts"), "export const visible = true;\n");
    await writeFile(join(projectRoot, "private", "notes.md"), "private marker\n");

    const project = { id: "p2", name: "Demo 2", path: projectRoot };
    const index = createProjectIndex({
      stateDir: join(root, "state"),
      resolveProject: async () => project
    });

    const result = await index.rebuild(project.id, { exclude: ["private"] });
    assert.equal(result.files, 1);
    assert.ok(result.skipped.some(item => item.path === "private"));
    assert.equal((await index.search(project.id, "private marker")).results.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("project index never follows symlinks outside the canonical project root", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-symlink-"));
  const projectRoot = join(root, "project");
  const outside = join(root, "outside");
  try {
    await mkdir(projectRoot, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(projectRoot, "safe.ts"), "export const safe = true;\n");
    await writeFile(join(outside, "secret.ts"), "export const stolenSecret = true;\n");
    await symlink(join(outside, "secret.ts"), join(projectRoot, "escape.ts"));

    const project = { id: "p3", name: "Symlink", path: projectRoot };
    const stateDir = join(root, "state");
    const index = createProjectIndex({ stateDir, resolveProject: async () => project });
    await index.rebuild(project.id);

    assert.equal((await index.search(project.id, "stolenSecret")).results.length, 0);
    assert.equal((await index.search(project.id, "safe")).results[0].path, "safe.ts");
    assert.deepEqual((await readdir(stateDir)).filter(name => name.endsWith(".tmp")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project index excludes token, credential, and secret-directory content by default", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-sensitive-"));
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  try {
    await mkdir(join(projectRoot, "src"), { recursive: true });
    await mkdir(join(projectRoot, "secrets"), { recursive: true });
    await mkdir(join(projectRoot, ".ssh"), { recursive: true });
    await writeFile(join(projectRoot, "src", "auth.ts"), "export function authenticate() { return true; }\n");
    await writeFile(join(projectRoot, "tokens.json"), "{\"accessToken\":\"must-not-index-token\"}\n");
    await writeFile(join(projectRoot, ".npmrc"), "//registry.example/:_authToken=must-not-index-npm\n");
    await writeFile(join(projectRoot, "secrets", "config.json"), "{\"password\":\"must-not-index-secret-dir\"}\n");
    await writeFile(join(projectRoot, ".ssh", "notes.txt"), "must-not-index-ssh\n");

    const project = { id: "p-sensitive", name: "Sensitive", path: projectRoot };
    const index = createProjectIndex({ stateDir, resolveProject: async () => project });
    const built = await index.rebuild(project.id);

    assert.equal(built.files, 1);
    const stored = await readFile(join(stateDir, "p-sensitive.json"), "utf8");
    for (const marker of ["must-not-index-token", "must-not-index-npm", "must-not-index-secret-dir", "must-not-index-ssh"]) {
      assert.equal((await index.search(project.id, marker)).results.length, 0);
      assert.equal(stored.includes(marker), false, "sensitive content must not be persisted in the index file");
    }
    assert.ok(built.skipped.some(item => item.path === "tokens.json" && item.reason === "sensitive-file-default"));
    assert.ok(built.skipped.some(item => item.path === ".npmrc" && item.reason === "sensitive-file-default"));
    assert.ok(built.skipped.some(item => item.path === "secrets" && item.reason === "sensitive-directory-default"));
    assert.ok(built.skipped.some(item => item.path === ".ssh" && item.reason === "sensitive-directory-default"));
    assert.deepEqual((await index.repoMap(project.id)).files.map(file => file.path), ["src/auth.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reindex drops deleted, newly excluded, and newly sensitive files instead of reusing stale entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-delete-"));
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  try {
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "keep.md"), "keep marker\n");
    await writeFile(join(projectRoot, "remove.md"), "deleted marker\n");
    await writeFile(join(projectRoot, "private.md"), "excluded marker\n");
    await writeFile(join(projectRoot, "becomes-sensitive.md"), "sensitive rename marker\n");

    const project = { id: "p-delete", name: "Delete consistency", path: projectRoot };
    const index = createProjectIndex({ stateDir, resolveProject: async () => project });
    await index.rebuild(project.id);
    assert.equal((await index.search(project.id, "deleted")).results.length, 1);

    await rm(join(projectRoot, "remove.md"));
    await rename(join(projectRoot, "becomes-sensitive.md"), join(projectRoot, "token.json"));
    const second = await index.rebuild(project.id, { exclude: ["private.md"] });

    assert.equal((await index.search(project.id, "deleted")).results.length, 0);
    assert.equal((await index.search(project.id, "excluded")).results.length, 0);
    assert.equal((await index.search(project.id, "rename")).results.length, 0);
    const paths = (await index.repoMap(project.id)).files.map(file => file.path);
    assert.deepEqual(paths, ["keep.md"]);
    const stored = await readFile(join(stateDir, "p-delete.json"), "utf8");
    for (const marker of ["deleted marker", "excluded marker", "sensitive rename marker"]) {
      assert.equal(stored.includes(marker), false, "stale deleted content must not remain in the index file");
    }
    assert.ok(second.skipped.some(item => item.path === "private.md" && item.reason === "user-excluded"));
    assert.ok(second.skipped.some(item => item.path === "token.json" && item.reason === "sensitive-file-default"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("same-size same-mtime edits are not reused because inode change time is part of the reuse key", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-ctime-"));
  const projectRoot = join(root, "project");
  try {
    await mkdir(projectRoot, { recursive: true });
    const target = join(projectRoot, "mutable.md");
    await writeFile(target, "aaaaa\n");

    const project = { id: "p-ctime", name: "ctime", path: projectRoot };
    const index = createProjectIndex({ stateDir: join(root, "state"), resolveProject: async () => project });
    await index.rebuild(project.id);
    const before = await stat(target);
    await new Promise(resolve => setTimeout(resolve, 10));
    await writeFile(target, "bbbbb\n");
    await utimes(target, before.atime, before.mtime);

    const second = await index.rebuild(project.id);
    assert.equal(second.reusedFiles, 0);
    assert.equal((await index.search(project.id, "aaaaa")).results.length, 0);
    assert.equal((await index.search(project.id, "bbbbb")).results.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("overlapping rebuilds finish with the newest project deletion state", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-race-"));
  const projectRoot = join(root, "project");
  try {
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "remove.md"), "race deletion marker\n");
    for (let count = 0; count < 80; count += 1) {
      await writeFile(join(projectRoot, `file-${String(count).padStart(3, "0")}.md`), `padding ${count}\n`);
    }

    const project = { id: "p-race", name: "Race", path: projectRoot };
    const index = createProjectIndex({ stateDir: join(root, "state"), resolveProject: async () => project });
    const first = index.rebuild(project.id);
    await new Promise(resolve => setImmediate(resolve));
    await rm(join(projectRoot, "remove.md"));
    const second = index.rebuild(project.id);
    await Promise.all([first, second]);

    assert.equal((await index.search(project.id, "race deletion marker")).results.length, 0);
    assert.equal((await index.repoMap(project.id)).files.some(file => file.path === "remove.md"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("remove is serialized behind an in-flight rebuild so an index cannot be resurrected", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-remove-race-"));
  const projectRoot = join(root, "project");
  try {
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "README.md"), "remove race marker\n");
    const project = { id: "p-remove-race", name: "Remove race", path: projectRoot };
    let releaseRebuild;
    const rebuildGate = new Promise(resolve => { releaseRebuild = resolve; });
    const index = createProjectIndex({
      stateDir: join(root, "state"),
      resolveProject: async () => {
        await rebuildGate;
        return project;
      }
    });

    const rebuilding = index.rebuild(project.id);
    const removing = index.remove(project.id);
    await new Promise(resolve => setImmediate(resolve));
    releaseRebuild();
    await Promise.all([rebuilding, removing]);

    assert.deepEqual(await index.status(project.id), { ready: false, projectId: project.id });
    await assert.rejects(() => index.search(project.id, "remove race marker"), /has not been built|Project not found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an index whose project path changed is stale and cannot be searched", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-stale-registration-"));
  const projectRoot = join(root, "project");
  const movedRoot = join(root, "moved");
  try {
    await mkdir(projectRoot, { recursive: true });
    await mkdir(movedRoot, { recursive: true });
    await writeFile(join(projectRoot, "README.md"), "registered path marker\n");
    const project = { id: "p-stale", name: "Stale", path: projectRoot };
    const index = createProjectIndex({ stateDir: join(root, "state"), resolveProject: async () => project });
    await index.rebuild(project.id);

    project.path = movedRoot;
    assert.deepEqual(await index.status(project.id), { ready: false, projectId: project.id, stale: true });
    await assert.rejects(() => index.search(project.id, "registered path marker"), /does not match the current project registration/);
    await assert.rejects(() => index.repoMap(project.id), /does not match the current project registration/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("removing a registered project removes its saved index before registry mutation", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const start = source.indexOf("async function projectRemove");
  assert.notEqual(start, -1);
  const end = source.indexOf("\nasync function", start + 1);
  const body = source.slice(start, end === -1 ? undefined : end);
  const removeIndex = body.indexOf("await projectIndex.remove(id)");
  const writeRegistry = body.indexOf("await writeProjectRegistry(next)");
  assert.notEqual(removeIndex, -1);
  assert.notEqual(writeRegistry, -1);
  assert.ok(removeIndex < writeRegistry, "the stale index must be removed before the project registration update can succeed");
});

test("rebuild operations are serialized per project", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-serialized-"));
  const projectRoot = join(root, "project");
  try {
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "README.md"), "serialized rebuild marker\n");
    const project = { id: "p-serialized", name: "Serialized", path: projectRoot };
    let releaseFirst;
    let resolveCalls = 0;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
    const index = createProjectIndex({
      stateDir: join(root, "state"),
      resolveProject: async () => {
        resolveCalls += 1;
        if (resolveCalls === 1) await firstGate;
        return project;
      }
    });

    const first = index.rebuild(project.id);
    const second = index.rebuild(project.id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resolveCalls, 1, "the second rebuild must not start while the first is in flight");
    releaseFirst();
    await Promise.all([first, second]);
    assert.equal(resolveCalls, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("remove is serialized behind queued rebuilds so an index cannot be resurrected", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-remove-queued-"));
  const projectRoot = join(root, "project");
  try {
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "README.md"), "queued remove race marker\n");
    const project = { id: "p-remove-queued", name: "Remove queued", path: projectRoot };
    const index = createProjectIndex({ stateDir: join(root, "state"), resolveProject: async () => project });

    const first = index.rebuild(project.id);
    const second = index.rebuild(project.id);
    const removed = index.remove(project.id);
    await Promise.all([first, second, removed]);

    assert.deepEqual(await index.status(project.id), { ready: false, projectId: project.id });
    await assert.rejects(() => index.search(project.id, "queued remove race marker"), /has not been built/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project index drops deleted files on rebuild and minimizes returned search/map payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-boundary-"));
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  try {
    await mkdir(join(projectRoot, "src"), { recursive: true });
    const targetFile = join(projectRoot, "src", "ephemeral.ts");
    await writeFile(targetFile, "export function ephemeralToken() { return 'synthetic-marker-123'; }\n", "utf8");
    await writeFile(join(projectRoot, "id_rsa"), "SYNTHETIC-PRIVATE-KEY-MARKER\n", "utf8");

    const project = { id: "p4", name: "Boundary", path: projectRoot };
    const index = createProjectIndex({ stateDir, resolveProject: async () => project });

    await index.rebuild(project.id);
    // Sensitive key file is excluded.
    assert.equal((await index.search(project.id, "SYNTHETIC-PRIVATE-KEY-MARKER")).results.length, 0);

    // Search result minimizes data: relative path only, no host root path.
    const found = await index.search(project.id, "ephemeralToken");
    assert.ok(found.results.length >= 1);
    assert.equal(found.results[0].path, "src/ephemeral.ts");
    assert.equal(JSON.stringify(found).includes(projectRoot), false);

    // Delete the file and rebuild; stale entries must be removed.
    await rm(targetFile);
    const rebuilt = await index.rebuild(project.id);
    assert.equal(rebuilt.files, 0);
    assert.equal((await index.search(project.id, "ephemeralToken")).results.length, 0);
    const mapAfterDelete = await index.repoMap(project.id);
    assert.equal(mapAfterDelete.symbols.some(s => s.name === "ephemeralToken"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project index reflects file modification, rename, deletion, and recovers after interrupted indexing", async () => {
  const { rename: fsRename } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "devmoter-index-freshness-"));
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  try {
    await mkdir(join(projectRoot, "src"), { recursive: true });
    await writeFile(join(projectRoot, "src", "alpha.ts"), "export function alphaOld() { return 1; }\n");
    await writeFile(join(projectRoot, "src", "beta.ts"), "export function betaKeep() { return 2; }\n");
    await writeFile(join(projectRoot, "src", "gamma.ts"), "export function gammaDelete() { return 3; }\n");

    const project = { id: "p4", name: "Freshness", path: projectRoot };
    const index = createProjectIndex({ stateDir, resolveProject: async () => project });

    await index.rebuild(project.id);
    assert.ok((await index.search(project.id, "alphaOld")).results.length >= 1);
    assert.ok((await index.search(project.id, "betaKeep")).results.length >= 1);
    assert.ok((await index.search(project.id, "gammaDelete")).results.length >= 1);

    // 1. Modify alpha.ts, 2. Rename beta.ts -> beta-renamed.ts, 3. Delete gamma.ts
    await writeFile(join(projectRoot, "src", "alpha.ts"), "export function alphaNew() { return 10; }\n");
    await fsRename(join(projectRoot, "src", "beta.ts"), join(projectRoot, "src", "beta-renamed.ts"));
    await rm(join(projectRoot, "src", "gamma.ts"));

    // 4. Simulate leftover .tmp file from an interrupted writeIndex
    await writeFile(join(stateDir, `${project.id}.json.99999.deadbeef.tmp`), "{corrupted", "utf8");

    await index.rebuild(project.id);

    // Old content/paths/symbols must not remain
    assert.equal((await index.search(project.id, "alphaOld")).results.length, 0);
    assert.equal((await index.search(project.id, "gammaDelete")).results.length, 0);

    // New content and renamed path must be present
    const alphaNew = await index.search(project.id, "alphaNew");
    assert.ok(alphaNew.results.length >= 1);
    assert.equal(alphaNew.results[0].path, "src/alpha.ts");

    const betaRes = await index.search(project.id, "betaKeep");
    assert.ok(betaRes.results.length >= 1);
    assert.equal(betaRes.results[0].path, "src/beta-renamed.ts");

    const map = await index.repoMap(project.id);
    assert.ok(!map.symbols.some(s => s.name === "gammaDelete"));
    assert.ok(map.symbols.some(s => s.name === "alphaNew"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
