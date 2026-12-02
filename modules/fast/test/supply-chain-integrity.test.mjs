import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const text = path => readFile(join(root, path), "utf8");

test("FAST npm dependencies are pinned by lockfile integrity to the public registry", async () => {
  const pkg = JSON.parse(await text("package.json"));
  const lock = JSON.parse(await text("package-lock.json"));
  assert.equal(lock.lockfileVersion, 3);

  for (const group of ["dependencies", "devDependencies"]) {
    for (const [name, spec] of Object.entries(pkg[group] || {})) {
      assert.doesNotMatch(String(spec), /^(?:\*|latest|git(?:\+[^:]+)?:|https?:|file:|link:|github:|gitlab:|bitbucket:)/i, `${group}.${name} must not use a mutable or non-registry spec`);
      assert.equal(lock.packages?.[""]?.[group]?.[name], spec, `${group}.${name} matches the lockfile root`);
    }
  }

  const unpinned = Object.entries(lock.packages || {})
    .filter(([path, entry]) => path && !entry.link)
    .filter(([, entry]) => !String(entry.resolved || "").startsWith("https://registry.npmjs.org/") || !/^sha512-[A-Za-z0-9+/]+=*$/.test(String(entry.integrity || "")))
    .map(([path]) => path);
  assert.deepEqual(unpinned, []);
});

test("FAST build workflows keep least-privilege pinned supply-chain boundaries", async () => {
  const workflowDir = join(root, ".github/workflows");
  const files = (await readdir(workflowDir)).filter(name => /\.ya?ml$/.test(name)).sort();
  assert.ok(files.length > 0);

  for (const file of files) {
    const workflow = await readFile(join(workflowDir, file), "utf8");
    const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map(match => match[1]);
    const unpinned = uses.filter(ref => !ref.startsWith("./") && !/@[0-9a-f]{40}$/.test(ref));
    assert.deepEqual(unpinned, [], `${file} pins actions to commit SHAs`);
    assert.doesNotMatch(workflow, /^\s*pull_request_target\s*:/m, `${file} does not use pull_request_target`);
    assert.match(workflow, /permissions:\n\s+contents: read/, `${file} keeps contents read-only`);
    assert.match(workflow, /^\s*timeout-minutes:\s*\d+/m, `${file} bounds job runtime`);
    const checkouts = (workflow.match(/uses:\s*actions\/checkout@/g) || []).length;
    const hardened = (workflow.match(/persist-credentials:\s*false/g) || []).length;
    assert.equal(hardened, checkouts, `${file} never persists checkout credentials`);
  }

  const auditWorkflow = await text(".github/workflows/security-audit.yml");
  assert.match(auditWorkflow, /npm audit signatures/, "registry signatures are verified in CI");
  const audit = await text("scripts/security-audit.mjs");
  assert.match(audit, /every package-lock entry has an npm registry URL and a sha512 integrity hash/, "the executable audit keeps the lockfile integrity gate");
});
