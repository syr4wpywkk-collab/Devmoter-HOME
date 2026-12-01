import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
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
