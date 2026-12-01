import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");

test("module provenance rows use full commits for every imported upstream module", () => {
  const rows = read("modules/SOURCES.tsv").trim().split(/\r?\n/).slice(1).map((line) => line.split("\t"));
  assert.deepEqual(rows.map((row) => row[0]).sort(), ["base", "devagent", "fast", "math-engine", "office", "security-agent"]);
  for (const [module, repository, ref, commit] of rows) {
    assert.match(repository ?? "", /^https:\/\/github\.com\/[^/]+\/[^/]+$/, `${module} repository`);
    assert.equal(ref, "main", `${module} ref`);
    assert.match(commit ?? "", /^[0-9a-f]{40}$/, `${module} commit`);
  }
});

test("BASE engines are pinned by commit and tree, carry license files, and have offline/online verification", () => {
  const manifest = JSON.parse(read("modules/base/engines/manifest.json")) as { engines: { name: string; directory: string; repository: string; branch: string; commit: string; tree: string; licenseFile: string }[] };
  assert.equal(manifest.engines.length, 4);
  for (const engine of manifest.engines) {
    assert.match(engine.commit, /^[0-9a-f]{40}$/, engine.name);
    assert.match(engine.tree, /^[0-9a-f]{40}$/, engine.name);
    assert.match(engine.repository, /^https:\/\/github\.com\//, engine.name);
    assert.ok(existsSync(path.join(root, "modules/base", engine.directory, engine.licenseFile)), `${engine.name}/${engine.licenseFile}`);
  }
  const verifier = read("modules/base/scripts/upstream/verify.ts");
  assert.match(verifier, /verifyVendoredTrees/);
  assert.match(verifier, /uncommitted-changes/);
  assert.match(verifier, /verifyUpstream/);
  assert.match(verifier, /compare\/\$\{pin\.commit\}/);
});

test("engine builds record provenance and the container build is digest-pinned, offline and read-only", () => {
  const build = read("modules/base/scripts/build/build.ts");
  assert.match(build, /['"]archive['"]/);
  assert.match(build, /BUILD_INFO\.json/);
  assert.match(build, /binaries\[name\] = await sha256\(file\)/);
  assert.match(build, /SOURCE_DATE_EPOCH/);
  assert.match(build, /GIT_CEILING_DIRECTORIES/);
  assert.match(read("modules/base/scripts/build/Dockerfile"), /^FROM node:22-bookworm-slim@sha256:[0-9a-f]{64}$/m);
  const container = read("modules/base/scripts/build/container.sh");
  assert.match(container, /--network none/);
  assert.match(container, /-v "\$root":\/repo:ro/);
});

test("Security Agent build is lockfile-based and rustup bootstrap is checksum-verified", () => {
  const script = read("scripts/build-security-agent.sh");
  assert.match(script, /cargo" build --release --locked/);
  assert.match(script, /rustup-init\.sha256/);
  assert.match(script, /sha256sum "\$tmp\/rustup-init"/);
  assert.match(script, /install -m 755 "\$TARGET_DIR\/release\/\$b"/);
});

test("the release audit records both implemented controls and unmet release gates", () => {
  const audit = read("docs/security/artifact-provenance-release-audit.md");
  for (const required of [
    "署名済みインストーラや事前ビルド済みバイナリを公開していません",
    "BUILD_INFO.json",
    "signed tag / signed commit / expected commit allowlist を検証しない",
    "再現性ビルドは保証されていない",
    "実機ARM64検証は未完",
    "SBOM",
    "fail closed"
  ]) {
    assert.ok(audit.includes(required), required);
  }
});
