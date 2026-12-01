# Office Worker Isolation Design (Issue #130)

## Overview
Office document parsing and conversion (`docx`, `xlsx`, `pptx`, `pdf`) are executed under a dedicated worker supervisor (`modules/fast/server/office/worker-supervisor.mjs`) so that malformed inputs, resource exhaustion, or parser crashes cannot take down the main server process.

## Isolation Boundaries
- **Filesystem**: Workers receive only the in-memory document bytes (or a scoped temporary directory when required). No arbitrary filesystem read/write access is granted.
- **Network**: Outbound network access is disabled by default for parsing workers; no environment credentials or proxy tokens are inherited (`env: {}`).
- **Process / Thread**: Tasks run in isolated worker contexts with explicit resource bounds.

## Resource Limits
- **Timeout**: Default `10,000 ms` per parse/conversion task. Exceeding the timeout terminates the worker and rejects the request fail-closed.
- **Memory**: Bounded via V8 `resourceLimits` (`maxOldGenerationSizeMb`, `maxYoungGenerationSizeMb`).
- **Concurrency**: Bounded by `maxConcurrent` (default `4`) and `maxQueue` (default `16`). Requests exceeding capacity are rejected with a 503-equivalent error rather than queuing unboundedly.
- **CPU**: Bounded by timeout and concurrency cap; runaway loops are terminated on timeout.

## Crash & Shutdown Handling
- Unexpected worker exits or uncaught errors are caught by the supervisor, logged without leaking document contents, and reported as a safe failure to the caller while the main server continues operating.
- `shutdown()` terminates all active workers and rejects pending queued tasks.
- If worker isolation cannot be initialized (e.g., unsupported runtime or invalid configuration), the supervisor fails closed and rejects tasks rather than falling back to unisolated execution.

## ARM64 Compatibility
- Uses standard Node.js `worker_threads` / `child_process` APIs without native x86-only binaries, ensuring identical behavior on `linux/arm64` and `linux/x64`.
