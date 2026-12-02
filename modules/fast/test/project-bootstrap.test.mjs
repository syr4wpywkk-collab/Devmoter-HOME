import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBootstrapProjectPaths, prioritizeDefaultProject } from "../server/project-bootstrap.mjs";

test("bootstrap prefers OpenCode, deduplicates aliases and never registers installation", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "dm-bootstrap-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const install = join(home, "install"), oc = join(home, "oc"), codex = join(home, "codex");
  for (const path of [install, oc, codex]) await mkdir(path);
  const alias = join(home, "install-alias"), ocAlias = join(home, "oc-alias");
  await symlink(install, alias);
  await symlink(oc, ocAlias);
  const options = { installDirectory: install, normalizeProjectPath: realpath };
  assert.deepEqual(await resolveBootstrapProjectPaths({ ...options, openCodeDirectory: oc, codexDirectory: codex }), [oc, codex]);
  assert.deepEqual(await resolveBootstrapProjectPaths({ ...options, openCodeDirectory: ocAlias, codexDirectory: oc }), [oc]);
  assert.deepEqual(await resolveBootstrapProjectPaths({ ...options, openCodeDirectory: alias, codexDirectory: codex }), [codex]);
  assert.deepEqual(await resolveBootstrapProjectPaths(options), []);
  assert.deepEqual(await resolveBootstrapProjectPaths({ ...options, openCodeDirectory: join(home, "missing") }), []);
});

test("default ordering preserves registered entries and ignores unavailable projects", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "dm-project-order-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const a = join(home, "a"), b = join(home, "b");
  await mkdir(a); await mkdir(b);
  const projects = [{ id: "a", path: a }, { id: "b", path: b, available: true }];
  assert.deepEqual((await prioritizeDefaultProject(projects, b)).map(p => p.id), ["b", "a"]);
  assert.deepEqual(projects.map(p => p.id), ["a", "b"]);
  const unavailable = [projects[0], { ...projects[1], available: false }];
  assert.deepEqual(await prioritizeDefaultProject(unavailable, b), unavailable);
});
