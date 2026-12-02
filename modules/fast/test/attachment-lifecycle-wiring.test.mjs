import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("server wires backend upload failure cleanup, explicit discard, and bounded periodic retention", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");

  assert.match(source, /sweepBackendUploadDirectory\(UPLOAD_DIR/);
  assert.match(source, /setInterval\(\(\) => \{\s*void queueBackendUploadSweep\(\);\s*\}, BACKEND_UPLOAD_SWEEP_INTERVAL_MS\)/);
  assert.match(source, /const temporaryPath = join\(UPLOAD_DIR, `\.devmoter-upload-\$\{randomUUID\(\)\}\.tmp`\)/);
  assert.match(source, /await writeFileNoFollow\(temporaryPath, buffer, \{ mode: 0o600 \}\)/);
  assert.match(source, /await rename\(temporaryPath, path\)/);
  assert.match(source, /await rm\(temporaryPath, \{ force: true \}\)/);
  assert.match(source, /await queueBackendUploadSweep\(\)/);
  assert.match(source, /if \(uploadId\) uploadRegistry\.remove\(uploadId\)/);
  assert.match(source, /if \(uploadPath\) await rm\(uploadPath, \{ force: true \}\)/);
  assert.match(source, /clearInterval\(backendUploadSweepTimer\)/);
  assert.match(source, /req\.method === "DELETE" && codexUploadMatch/);
  assert.match(source, /await codexUploadDelete\(codexUploadMatch\[1\], res\)/);
});

test("server wires API attachment periodic cleanup and both chat surfaces discard removed staged uploads", async () => {
  const [server, codex, opencode] = await Promise.all([
    readFile(new URL("../server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/codex.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/opencode.ts", import.meta.url), "utf8")
  ]);

  assert.match(server, /setInterval\(\(\) => \{\s*void cleanupMultiApiAttachmentsQuietly\(\);\s*\}, MULTI_API_ATTACHMENT_SWEEP_INTERVAL_MS\)/);
  for (const source of [codex, opencode]) {
    assert.match(source, /discardBackendUpload\(attachment\.uploadId\)/);
  }
});
