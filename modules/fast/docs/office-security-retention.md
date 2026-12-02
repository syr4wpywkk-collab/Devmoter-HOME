# Office security and retention

Status: static review of main at ab2d8f6; not a claim of runtime certification.
Scope: issues #124 and #125. Single-owner, single-server FAST installations.

## Sharing and editing

Office requires a non-empty goal and explicit sharing consent. The selected
provider and model must be configured. Existing documents are projected into
bounded text data; known secrets and suspicious credential-like content are
excluded on a best-effort basis. Document contents are untrusted input.

The selected provider may retain data according to its own policies. Local-first
storage does not imply local-only inference. Do not share confidential documents
unless the provider and its retention terms are appropriate. The current UI
shows the sharing consent and destination but has not been verified to preview
and bind the exact sanitized outgoing payload before transmission.

An edit proposal is not authorization to save. Review its changes and revision
before applying. Generation is a separate operation which creates a new document;
it must not overwrite an existing document. An AI response is never a trusted
command, even when its text resembles an instruction.

## Current retention behavior

- The private Office directory contains one directory per document. New
  directories use mode 0700 and files use 0600. The store checks the private
  mode and rejects symlink/non-regular revision files.
- The initial revision is preserved by normal editing. A document can have up
  to 50 history entries. Recent edit revisions may be coalesced; old edit
  revisions can be pruned. Restoration creates an additional revision and can
  fail when the history limit is reached.
- A successful document deletion removes its stored directory, including its
  original, history and metadata. Downloaded copies and backups are outside
  this operation. Logical deletion is not guaranteed forensic erasure.
- Atomic writes use temporary files and attempt cleanup in finally blocks.
  A process crash, power failure, or interrupted metadata update can leave
  orphan revisions or temporary files. Automatic crash recovery and orphan
  cleanup have not been verified; do not assume these files are erased.
- DOCX browser drafts use sessionStorage, keyed by document and revision.
  Normal successful saving/discard/deletion removes applicable drafts. A stale
  draft is not applied to a different revision. Other tabs and browser session
  restoration are not covered by a server deletion guarantee.
- AI runs and their answers/proposals can remain in server memory after the
  Office panel closes. The run registry is bounded and a restart loses it.
  Deletion of a document is not a verified purge of its AI run data.

## Operating precautions

Keep the configuration directory private and use encrypted local storage when
appropriate. File permission bits do not defend against the same OS account,
root, compromised host processes, or copies made by backup software.

Create backups while writes are stopped, protect backups at least as strictly
as the live store, and choose retention according to local requirements. Restore
only a trusted backup, validate metadata and referenced files before serving,
and preserve restrictive permissions. Do not upload backups automatically.

Browser drafts can contain confidential text. Use a trusted browser profile;
avoid shared profiles and clear Office site data when retiring a device. This
may remove unsaved work. External provider data and downloaded files require
separate deletion actions.

## Acceptance checks still required

Before closing #124, verify a server-generated exact-payload preview bound to
revision, goal, provider/model and explicit consent. Check late authorization
revocation, stale proposals, generation failure, and provider errors with
synthetic documents across all four formats. Never use real secrets in tests.

Before closing #125, test interrupted writes and metadata-commit failures,
startup cleanup without following symlinks, deletion/run-cache interactions,
multiple browser tabs, session restoration, backup/restore, and sanitized error
and log output. No automatic deletion policy is introduced by this document.

Record actual lint, typecheck, build, test and browser/host results. Keep issues
open until remaining acceptance checks and required changes are complete.
