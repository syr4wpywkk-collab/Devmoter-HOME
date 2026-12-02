import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript-legacy";
import { JSDOM } from "jsdom";
import * as i18nCore from "../src/i18n-core.mjs";

async function loadBoundedTranscript() {
  const source = await readFile(new URL("../src/bounded-transcript.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText;
  const exports = {};
  new Function("require", "exports", compiled)(name => {
    if (name === "./i18n") return i18nCore;
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return exports;
}

function fill(container, count) {
  for (let index = 0; index < count; index += 1) {
    const row = container.ownerDocument.createElement("div");
    row.className = "message-row";
    row.dataset.index = String(index);
    container.append(row);
  }
}

function contentRows(container) {
  return [...container.children].filter(node => !node.classList.contains("devmoter-transcript-truncated"));
}

test("transcript limit preserves the newest rows and keeps one persistent loss notice", async () => {
  const { enforceTranscriptLimit } = await loadBoundedTranscript();
  const dom = new JSDOM("<!doctype html><div id='transcript'></div>");
  const transcript = dom.window.document.querySelector("#transcript");
  fill(transcript, 405);

  assert.equal(enforceTranscriptLimit(transcript, 400), 5);
  assert.equal(contentRows(transcript).length, 400);
  assert.equal(contentRows(transcript)[0].dataset.index, "5");

  const notice = transcript.querySelector(".devmoter-transcript-truncated");
  assert.equal(notice.getAttribute("role"), "status");
  assert.match(notice.textContent, /latest 400 transcript items/);
  assert.match(notice.textContent, /5 older items are hidden/);
  assert.match(notice.textContent, /server history is not deleted/);

  const appended = dom.window.document.createElement("div");
  appended.className = "message-row";
  appended.dataset.index = "405";
  transcript.append(appended);
  assert.equal(enforceTranscriptLimit(transcript, 400), 1);

  assert.equal(transcript.querySelectorAll(".devmoter-transcript-truncated").length, 1);
  assert.equal(contentRows(transcript).length, 400);
  assert.equal(contentRows(transcript).at(-1).dataset.index, "405");
  assert.match(notice.textContent, /6 older items are hidden/);
});

test("transcript trimming skips protected live rows without deleting the notice", async () => {
  const { enforceTranscriptLimit } = await loadBoundedTranscript();
  const dom = new JSDOM("<!doctype html><div id='transcript'></div>");
  const transcript = dom.window.document.querySelector("#transcript");
  fill(transcript, 5);
  const protectedRow = transcript.children[0];

  const removed = enforceTranscriptLimit(transcript, 3, {
    protect: node => node === protectedRow
  });

  assert.equal(removed, 2);
  assert.equal(contentRows(transcript).length, 3);
  assert.equal(contentRows(transcript)[0], protectedRow);
  assert.deepEqual(contentRows(transcript).map(row => row.dataset.index), ["0", "3", "4"]);

  const appended = dom.window.document.createElement("div");
  appended.className = "message-row";
  transcript.append(appended);
  enforceTranscriptLimit(transcript, 3, { protect: node => node === protectedRow });
  assert.equal(transcript.querySelectorAll(".devmoter-transcript-truncated").length, 1);
  assert.equal(contentRows(transcript).length, 3);
});

test("chat surfaces use one bounded transcript policy instead of the legacy virtualizer", async () => {
  const [opencode, codex, workspaceControl, styles] = await Promise.all([
    readFile(new URL("../src/opencode.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/codex.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/workspace-control.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/styles/tools.css", import.meta.url), "utf8")
  ]);

  for (const source of [opencode, codex]) {
    assert.match(source, /TRANSCRIPT_NODE_LIMIT = 400/);
    assert.match(source, /enforceTranscriptLimit\(transcript, TRANSCRIPT_NODE_LIMIT/);
    assert.match(source, /const followLatest = \(\) => \{\s*trimTranscript\(\);/);
  }
  assert.doesNotMatch(workspaceControl, /virtualizeTranscript|dm-virtual-placeholder|TRANSCRIPT_WINDOW/);
  assert.match(styles, /\.devmoter-transcript-truncated/);
});
