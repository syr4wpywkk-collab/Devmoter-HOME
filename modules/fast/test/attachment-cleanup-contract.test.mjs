import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("agent upload cleanup endpoint uses the mutation operation guard and removes registry plus file state", async () => {
  const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(server, /req\.method === "DELETE" && codexUploadMatch[\s\S]{0,300}?claimOperation\(req, res, `\$\{req\.method\}:\$\{url\.pathname\}`\)/);
  assert.match(server, /uploadRegistry\.remove\(uploadId\)/);
  assert.match(server, /removeTemporaryUploadFile\(UPLOAD_DIR, entry\.path\)/);
});

test("agent upload lifecycle uses atomic writes and bounded orphan sweeping", async () => {
  const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(server, /writeTemporaryUploadFile\(UPLOAD_DIR, path, buffer\)/);
  assert.match(server, /void sweepTemporaryUploads\(\)/);
  assert.match(server, /setInterval\(\(\) => void sweepTemporaryUploads\(\), 10 \* 60 \* 1000\)/);
});

test("API-chat attachment cleanup runs at startup and periodically while the server is alive", async () => {
  const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(server, /void sweepMultiApiAttachments\(\)/);
  assert.match(server, /setInterval\(\(\) => void sweepMultiApiAttachments\(\), 10 \* 60 \* 1000\)/);
  assert.match(server, /multiApiAttachmentSweeper\.unref\?\.\(\)/);
});

test("both agent frontends request server-side cleanup when an uploaded attachment chip is cancelled", async () => {
  const codex = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");
  const opencode = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
  for (const [name, source] of [["codex", codex], ["opencode", opencode]]) {
    assert.match(source, /function discardUploadedAttachment\(attachment: PendingAttachment\)/, name);
    assert.match(source, /`\/api\/codex\/upload\/\$\{encodeURIComponent\(attachment\.uploadId\)\}`/, name);
    assert.match(source, /discardUploadedAttachment\(attachment\);\s*\n\s*pendingAttachments = pendingAttachments\.filter/, name);
  }
});
