import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createOfficeAi } from "../server/office/ai.mjs";
import { createOfficeStore } from "../server/office/store.mjs";

const owner = { ownerId: "owner:synthetic-office" };
const other = { ownerId: "owner:synthetic-other" };
const secret = "SyntheticPrivateFixture123";
const visible = "Synthetic document data. Suggest a different title.";
const payload = {
  documentId: "synthetic-doc",
  revision: "synthetic-revision",
  goal: "Summarize the document",
  share: true,
  providerId: "synthetic-provider",
  model: "synthetic-model",
};

const documents = {
  docx: { blocks: [
    { id: "b1", editable: true, text: visible },
    { id: "b2", editable: true, text: secret },
  ] },
  pptx: { slides: [{ texts: [{ text: visible }, { text: secret }], tables: [] }] },
  pdf: { pages: [{ page: 1, text: visible }, { page: 2, text: secret }] },
  xlsx: { sheets: [{ name: "Public", cells: [
    { ref: "A1", value: visible }, { ref: "A2", value: secret },
  ] }] },
};

function fixture(format, reply = "Synthetic answer", authorize = async () => {}) {
  const calls = { prepare: 0, get: 0, chat: [], validate: 0 };
  const store = {
    get: async () => {
      calls.get++;
      return { id: payload.documentId, revision: payload.revision,
        format, ...documents[format] };
    },
    validate: async (...args) => { calls.validate++; return args[2]; },
    validateOps: async (...args) => { calls.validate++; return args[2]; },
    validatePdfShapes: async (...args) => { calls.validate++; return args[2]; },
    validateCells: async (...args) => { calls.validate++; return args[2]; },
  };
  const ai = createOfficeAi({ store, authorize,
    prepareChat: async (request) => {
      calls.prepare++;
      assert.equal(request.providerId, payload.providerId);
      assert.equal(request.model, payload.model);
      return {
        context: { planner: { providerName: "Synthetic", model: request.model } },
        secrets: [secret],
        chat: async (messages) => { calls.chat.push(messages); return reply; },
      };
    },
  });
  return { ai, calls };
}

async function settled(ai, id) {
  for (let i = 0; i < 200; i++) {
    const run = ai.get(id, owner);
    if (!["planning", "stop_requested"].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("Synthetic Office run did not settle");
}

for (const format of Object.keys(documents)) {
  test(`${format}: consent and stale revision prevent provider invocation`, async () => {
    const { ai, calls } = fixture(format);
    const mode = format === "pdf" ? "shape" : "edit";
    await assert.rejects(ai.ask({ ...payload, share: false }, owner));
    await assert.rejects(ai.start({ ...payload, mode, share: false }, owner));
    await assert.rejects(ai.generate({ ...payload, share: false }, owner));
    assert.equal(calls.prepare, 0);
    assert.equal(calls.get, 0);
    await assert.rejects(ai.ask({ ...payload, revision: "old" }, owner), { status: 409 });
    await assert.rejects(ai.start({ ...payload, mode, revision: "old" }, owner), { status: 409 });
    assert.equal(calls.chat.length, 0);
    assert.equal(calls.validate, 0);
  });

  test(`${format}: Q&A shares projected data only and restricts run access`, async () => {
    const { ai, calls } = fixture(format);
    const run = await ai.ask(payload, owner);
    assert.equal((await settled(ai, run.id)).status, "answered");
    assert.equal(calls.chat.length, 1);
    assert.equal(calls.validate, 0);
    const messages = calls.chat[0];
    assert.equal(messages[0].role, "system");
    assert.match(messages[0].content, /untrusted data/i);
    assert.equal(messages[1].role, "user");
    assert.ok(messages[1].content.includes(visible));
    assert.ok(!JSON.stringify(messages).includes(secret));
    assert.equal(run.sharing.excluded, 1);
    assert.throws(() => ai.get(run.id, other), { status: 403 });
    assert.throws(() => ai.stop(run.id, other), { status: 403 });
  });

  test(`${format}: revoked authorization prevents publication of a reply`, async () => {
    let checks = 0;
    const { ai, calls } = fixture(format, "Synthetic answer", async () => {
      if (++checks > 1) throw new Error("Authorization revoked");
    });
    const run = await ai.ask(payload, owner);
    const result = await settled(ai, run.id);
    assert.equal(result.status, "failed");
    assert.equal(result.answer, undefined);
    assert.equal(calls.chat.length, 1);
    assert.equal(calls.validate, 0);
  });
}

const proposals = {
  docx: { edits: [{ blockId: "b1", text: "Reviewed" }] },
  pptx: { ops: [{ type: "replaceText", from: visible, to: "Reviewed" }] },
  pdf: { edits: [{ kind: "metadata", title: "Reviewed" }] },
  xlsx: { edits: [{ cell: "Public!A1", text: "Reviewed" }] },
};

for (const [format, proposal] of Object.entries(proposals)) {
  test(`${format}: valid edits reach validation but do not save`, async () => {
    const { ai, calls } = fixture(format, JSON.stringify(proposal));
    const run = await ai.start({ ...payload, mode: format === "pdf" ? "shape" : "edit" }, owner);
    assert.equal((await settled(ai, run.id)).status, "proposed");
    assert.equal(calls.validate, 1);
    // No save/create/restore method is provided by this fixture.
  });
}

test("Office store retains the original and removes its own document directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "office-retention-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createOfficeStore({ rootDir: root });
  const doc = await store.blank("Synthetic.docx");
  const path = join(root, doc.id);
  assert.equal((await stat(root)).mode & 0o077, 0);
  assert.equal((await stat(path)).mode & 0o077, 0);
  const original = (await store.download(doc.id, doc.revision)).bytes;
  const block = doc.blocks.find((item) => item.editable);
  assert.ok(block);
  const saved = await store.save(doc.id, doc.revision, doc.blocks.map((item) =>
    item.id === block.id
      ? { id: item.id, type: "paragraph", runs: [{ text: visible }] }
      : { id: item.id }));
  const before = (await readdir(path)).sort();
  await assert.rejects(store.save(doc.id, doc.revision, []), { status: 409 });
  assert.deepEqual((await readdir(path)).sort(), before);
  const restored = await store.restore(doc.id, saved.revision, doc.revision);
  assert.equal(restored.history.length, 3);
  assert.ok(restored.revision !== doc.revision);
  assert.ok((await store.download(doc.id, doc.revision)).bytes.equals(original));
  assert.ok((await store.download(doc.id, restored.revision)).bytes.equals(original));
  for (const name of await readdir(path)) {
    assert.ok(!name.endsWith(".tmp"));
    assert.equal((await stat(join(path, name))).mode & 0o077, 0);
  }
  const reopened = createOfficeStore({ rootDir: root });
  assert.equal((await reopened.get(doc.id)).revision, restored.revision);
  const independent = await reopened.blank("Other.docx");
  await reopened.remove(doc.id);
  await assert.rejects(stat(path), { code: "ENOENT" });
  await assert.rejects(reopened.download(doc.id), { status: 404 });
  assert.equal((await reopened.get(independent.id)).id, independent.id);
});
