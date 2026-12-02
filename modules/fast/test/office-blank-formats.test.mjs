import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOfficeStore } from "../server/office/store.mjs";

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "office-blank-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return createOfficeStore({ rootDir: root });
}

test("blank creates valid local DOCX, PPTX, PDF, XLSX and preserves format", async (t) => {
  const store = await setup(t);
  for (const [ext, projected, stored] of [
    ["docx", "docx", "docx"],
    ["pptx", "pptx", "pptx"],
    ["pdf", "pdf", "pdf"],
    ["xlsx", "xlsx", "excel"],
  ]) {
    const name = `無題.${ext}`;
    const created = await store.blank(name);
    const reopened = await store.get(created.id);
    assert.equal(created.name, name);
    assert.equal(created.format, projected);
    assert.equal(reopened.format, projected);
    if (ext === "docx") assert.ok(reopened.blocks.some((b) => b.editable));
    if (ext === "pptx") {
      assert.equal(reopened.slides.length, 1);
      assert.equal(reopened.slides[0].texts.length, 0);
    }
    if (ext === "pdf") assert.equal(reopened.pageCount, 1);
    if (ext === "xlsx") {
      assert.equal(reopened.sheets.length, 1);
      assert.equal(reopened.sheets[0].cells.length, 0);
    }
    const { meta, bytes } = await store.download(created.id);
    assert.equal(meta.format, stored);
    assert.equal(meta.name, name);
    assert.equal(bytes.subarray(0, ext === "pdf" ? 4 : 2).toString(), ext === "pdf" ? "%PDF" : "PK");
  }
  assert.deepEqual((await store.list()).map((d) => d.format).sort(), ["docx", "excel", "pdf", "pptx"]);
});

test("blank rejects invalid names before persisting any files", async (t) => {
  const store = await setup(t);
  for (const name of [undefined, "", "file.txt", "../file.pdf", "/tmp/file.docx", ".xlsx"]) {
    await assert.rejects(store.blank(name), (e) => e.status === 400);
  }
  assert.deepEqual(await store.list(), []);
});
