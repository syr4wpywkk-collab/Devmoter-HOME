import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getFileDiff, getGitStatus, listChangedFiles } from "../server/git-workspace.mjs";

const execFileAsync = promisify(execFile);

async function git(cwd, ...args) {
  await execFileAsync("git", args, { cwd, encoding: "utf8" });
}

test("git workspace reports read-only status, files and bounded diffs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-git-"));
  try {
    await git(dir, "init");
    await git(dir, "config", "user.email", "test@example.com");
    await git(dir, "config", "user.name", "DevMoter Test");
    await writeFile(join(dir, "modified.txt"), "one\n");
    await writeFile(join(dir, "staged.txt"), "one\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-m", "init");

    await writeFile(join(dir, "modified.txt"), "one\ntwo\n");
    await writeFile(join(dir, "staged.txt"), "one\ntwo\n");
    await git(dir, "add", "staged.txt");
    await writeFile(join(dir, "untracked.txt"), "new\n");

    const status = await getGitStatus(dir);
    assert.equal(status.isGit, true);
    assert.equal(status.staged, 1);
    assert.equal(status.modified, 1);
    assert.equal(status.untracked, 1);
    assert.equal(status.conflicts, 0);

    const changed = await listChangedFiles(dir, { limit: 2, offset: 0 });
    assert.equal(changed.total, 3);
    assert.equal(changed.files.length, 2);
    assert.equal(changed.hasMore, true);

    const all = await listChangedFiles(dir, { limit: 10, offset: 0 });
    const byPath = new Map(all.files.map(file => [file.path, file]));
    assert.ok(byPath.get("modified.txt")?.status.includes("modified"));
    assert.ok(byPath.get("staged.txt")?.status.includes("staged"));
    assert.ok(byPath.get("untracked.txt")?.status.includes("untracked"));

    const modifiedDiff = await getFileDiff(dir, "modified.txt");
    assert.match(modifiedDiff.diff, /\+two/);

    const untrackedDiff = await getFileDiff(dir, "untracked.txt");
    assert.match(untrackedDiff.diff, /--- \/dev\/null/);

    await assert.rejects(() => getFileDiff(dir, "../escape.txt"), /inside the active project/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("untracked diffs never follow symlinks outside the project", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-git-root-"));
  const outside = await mkdtemp(join(tmpdir(), "devmoter-git-outside-"));
  try {
    await git(dir, "init");
    await git(dir, "config", "user.email", "test@example.com");
    await git(dir, "config", "user.name", "DevMoter Test");
    await writeFile(join(dir, "tracked.txt"), "safe\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-m", "init");

    const secret = "outside-secret-should-never-leak";
    await writeFile(join(outside, "secret.txt"), secret);
    await symlink(join(outside, "secret.txt"), join(dir, "leak.txt"));

    const diff = await getFileDiff(dir, "leak.txt");
    assert.doesNotMatch(diff.diff, new RegExp(secret));
    assert.match(diff.diff, /unreadable|Binary/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("large untracked files are bounded before content is read into the diff", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-git-large-"));
  try {
    await git(dir, "init");
    await git(dir, "config", "user.email", "test@example.com");
    await git(dir, "config", "user.name", "DevMoter Test");
    await writeFile(join(dir, "tracked.txt"), "safe\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-m", "init");
    await writeFile(join(dir, "large.txt"), "x".repeat(300 * 1024));

    const diff = await getFileDiff(dir, "large.txt");
    assert.match(diff.diff, /too large/i);
    assert.ok(diff.diff.length < 2048);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("untracked diffs preserve exact hunk lengths and missing-newline markers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-git-newlines-"));
  try {
    await git(dir, "init");
    await writeFile(join(dir, "with-newline.txt"), "first\n");
    await writeFile(join(dir, "without-newline.txt"), "second");
    await writeFile(join(dir, "empty.txt"), "");

    const withNewline = await getFileDiff(dir, "with-newline.txt");
    assert.match(withNewline.diff, /@@ -0,0 \+1,1 @@\n\+first\n/);
    assert.doesNotMatch(withNewline.diff, /No newline at end of file/);

    const withoutNewline = await getFileDiff(dir, "without-newline.txt");
    assert.match(withoutNewline.diff, /@@ -0,0 \+1,1 @@\n\+second\n\\ No newline at end of file/);

    const empty = await getFileDiff(dir, "empty.txt");
    assert.doesNotMatch(empty.diff, /@@ -0,0 \+1,/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("changed files preserve renames, deletions, binary files and special filenames", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-git-special-"));
  const specialName = "café \"quoted\" file.txt";
  const wildcardName = "literal *.txt";
  const newlineName = "line\nbreak.txt";
  const tabName = "tab\tname.txt";
  const backslashName = "back\\slash.txt";
  try {
    await git(dir, "init");
    await git(dir, "config", "user.email", "test@example.com");
    await git(dir, "config", "user.name", "DevMoter Test");
    await writeFile(join(dir, "old name.txt"), "same\n");
    await writeFile(join(dir, "deleted.txt"), "gone\n");
    await writeFile(join(dir, "image.bin"), Buffer.from([0, 1, 2, 3]));
    await writeFile(join(dir, specialName), "before\n");
    await writeFile(join(dir, wildcardName), "wildcard-before\n");
    await writeFile(join(dir, "literal other.txt"), "other-before\n");
    await writeFile(join(dir, newlineName), "newline-before\n");
    await writeFile(join(dir, tabName), "tab-before\n");
    await writeFile(join(dir, backslashName), "backslash-before\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-m", "init");

    await rename(join(dir, "old name.txt"), join(dir, "new name.txt"));
    await rm(join(dir, "deleted.txt"));
    await writeFile(join(dir, "image.bin"), Buffer.from([0, 1, 2, 3, 0, 4]));
    await writeFile(join(dir, specialName), "after\n");
    await writeFile(join(dir, wildcardName), "wildcard-after\n");
    await writeFile(join(dir, "literal other.txt"), "other-after\n");
    await writeFile(join(dir, newlineName), "newline-after\n");
    await writeFile(join(dir, tabName), "tab-after\n");
    await writeFile(join(dir, backslashName), "backslash-after\n");
    await git(dir, "add", "-A");

    const changed = await listChangedFiles(dir, { limit: 20, offset: 0 });
    const byPath = new Map(changed.files.map(file => [file.path, file]));

    const renamed = byPath.get("new name.txt");
    assert.equal(renamed?.originalPath, "old name.txt");
    assert.ok(renamed?.status.includes("renamed"));
    assert.equal(byPath.has("old name.txt"), false);

    assert.ok(byPath.get("deleted.txt")?.status.includes("deleted"));
    assert.equal(byPath.get("image.bin")?.binary, true);
    assert.equal(byPath.get(specialName)?.path, specialName);
    assert.equal(byPath.get(specialName)?.additions, 1);
    assert.equal(byPath.get(specialName)?.deletions, 1);
    assert.equal(byPath.get(wildcardName)?.additions, 1);
    assert.equal(byPath.get(newlineName)?.path, newlineName);
    assert.equal(byPath.get(newlineName)?.additions, 1);
    assert.equal(byPath.get(tabName)?.path, tabName);
    assert.equal(byPath.get(tabName)?.deletions, 1);
    assert.equal(byPath.get(backslashName)?.path, backslashName);
    assert.equal(byPath.get(backslashName)?.additions, 1);

    const renameDiff = await getFileDiff(dir, "new name.txt");
    assert.match(renameDiff.diff, /rename from old name\.txt/);
    assert.match(renameDiff.diff, /rename to new name\.txt/);
    assert.ok(renameDiff.status.includes("renamed"));

    const deletedDiff = await getFileDiff(dir, "deleted.txt");
    assert.match(deletedDiff.diff, /deleted file mode/);
    assert.ok(deletedDiff.status.includes("deleted"));

    const specialDiff = await getFileDiff(dir, specialName);
    assert.match(specialDiff.diff, /-before\n\+after/);

    const wildcardDiff = await getFileDiff(dir, wildcardName);
    assert.match(wildcardDiff.diff, /\+wildcard-after/);
    assert.doesNotMatch(wildcardDiff.diff, /\+other-after/);

    const newlineDiff = await getFileDiff(dir, newlineName);
    assert.match(newlineDiff.diff, /\+newline-after/);
    const tabDiff = await getFileDiff(dir, tabName);
    assert.match(tabDiff.diff, /\+tab-after/);
    const backslashDiff = await getFileDiff(dir, backslashName);
    assert.match(backslashDiff.diff, /\+backslash-after/);

    const binaryDiff = await getFileDiff(dir, "image.bin");
    assert.match(binaryDiff.diff, /Binary files/);
    assert.equal(binaryDiff.binary, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("untracked binary special filenames are labelled and their synthetic headers stay escaped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-git-untracked-special-"));
  const path = "binary\tfile.bin";
  try {
    await git(dir, "init");
    await writeFile(join(dir, path), Buffer.from([0, 1, 2, 3]));

    const diff = await getFileDiff(dir, path);
    assert.equal(diff.binary, true);
    assert.ok(diff.diff.includes('diff --git "a/binary\\tfile.bin" "b/binary\\tfile.bin"'));
    assert.equal(diff.diff.split("\n")[0].includes("\t"), false);

    const changed = await listChangedFiles(dir, { limit: 10, offset: 0 });
    assert.equal(changed.files[0]?.path, path);
    assert.ok(changed.files[0]?.status.includes("untracked"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
