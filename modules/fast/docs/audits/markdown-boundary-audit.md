# Markdown File Operation Boundary Audit (#134)

## 1. Summary
Audited Markdown file read/write boundaries in `modules/fast`:
- Path validation (`normalizeMarkdownPath` in `server/security-helpers.mjs`, `tools-ai/catalog.mjs`) rejects backslashes, NUL bytes, drive prefixes, `..` traversal, and non-`.md` extensions.
- Writes use `writeFileNoFollow` with `O_NOFOLLOW` so trailing symlinks, dangling symlinks, and non-regular files are rejected before writing.
- Existing regression suite (`test/project-markdown-nofollow-write.test.mjs`) verifies regular file creation/overwrite, symlink/dangling-symlink rejection, non-regular path rejection, and HTTP 501 fail-closed behavior when `O_NOFOLLOW` is absent.

## 2. OS Differences & Unsupported Environments
- **Linux / macOS**: `fs.constants.O_NOFOLLOW` is available; symlinked targets are rejected at open/write time.
- **Unsupported platforms (lacking `O_NOFOLLOW`)**: `writeFileNoFollow` and the HTTP Markdown save endpoint fail closed with HTTP `501` and do not create or modify files.
