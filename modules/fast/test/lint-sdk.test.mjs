import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ROOTS, runLint } from "../scripts/lint.mjs";

test("DEFAULT_ROOTS includes sdk and preserves existing roots", () => {
  for (const root of ["src", "server", "test", "scripts", "public", "cli", "e2e", "sdk"]) {
    assert.ok(DEFAULT_ROOTS.includes(root), `expected ${root} in DEFAULT_ROOTS`);
  }
});

test("runLint checks sdk files, detects syntax/conflict errors, and ignores node_modules/unlisted dirs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fast-lint-sdk-"));
  try {
    await mkdir(join(dir, "sdk"), { recursive: true });
    await mkdir(join(dir, "sdk/node_modules/pkg"), { recursive: true });
    await mkdir(join(dir, "dist"), { recursive: true });

    // Valid SDK file
    await writeFile(join(dir, "sdk/valid.mjs"), "export const ok = true;\n", "utf8");
    // Should be ignored (node_modules and unlisted dist/)
    await writeFile(join(dir, "sdk/node_modules/pkg/bad.mjs"), "export const = ;\n", "utf8");
    await writeFile(join(dir, "dist/bad.mjs"), "export const = ;\n", "utf8");

    const passResult = await runLint({ cwd: dir, initialFiles: [], checkManifest: false });
    assert.deepEqual(passResult.failures, []);
    assert.equal(passResult.checkedCount, 1);

    // Invalid JS syntax in sdk/
    await writeFile(join(dir, "sdk/syntax-error.mjs"), "export const broken = ;\n", "utf8");
    const syntaxResult = await runLint({ cwd: dir, initialFiles: [], checkManifest: false });
    assert.equal(syntaxResult.failures.length, 1);
    assert.match(syntaxResult.failures[0], /syntax-error\.mjs: JavaScript syntax check failed/);

    // Replace with merge conflict marker in sdk/
    await writeFile(
      join(dir, "sdk/syntax-error.mjs"),
      "<<<<<<< HEAD\nexport const a = 1;\n=======\nexport const a = 2;\n>>>>>>> branch\n",
      "utf8"
    );
    const conflictResult = await runLint({ cwd: dir, initialFiles: [], checkManifest: false });
    assert.ok(conflictResult.failures.some((f) => f.includes("unresolved merge-conflict marker")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
