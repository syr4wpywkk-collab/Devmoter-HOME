# AI Code Preview / Remote Browser migration

Status: contract-only; not enabled. Issues: HOME #144, #145, #146.
Reviewed main: ab2d8f6a7ddcbdda515fd497443a812eafd3fe6d.

## Existing boundaries

- `src/advanced.ts`: files, outputs, preview and models tabs; project selector.
- `src/settings.ts`: existing settings shell; migration destination.
- `src/app-registry.ts` and `src/app-shell.ts`: Browser app is a placeholder.
- `src/unified-workspace-nav.ts`: independent browser entry already exists.
- `src/remote-browser.ts`: existing display, navigation and driver controls.
- `server/browser-api.mjs`, `server/browser-session.mjs`,
  `server/browser-agent.mjs`, `cli/browser-mcp.mjs`: reuse authenticated
  browser sessions, isolated Chromium and the MCP transport.
- `server/git-workspace.mjs`: Git status and diff; not an execution sandbox.

## #144: isolated preview execution

The intent schema accepts only a registered opaque project ID, a full
lowercase SHA-1 commit ID, and an integer TTL of 60–1800 seconds.
A valid intent is not an authorization or proof of commit ownership.
Resolve PR/ref on the server; check repository identity and commit membership.
Any remote fetch requires separate explicit approval. Do not execute Git hooks,
filters, submodule setup or dependency scripts on the host. Bind approval to
owner/device, project, commit, build plan, resource policy and expiration;
consume it once and revalidate at launch. No client-provided command or token.

Use a dedicated detached worktree and an isolated execution worker. Do not
expose the shared Git metadata, other projects, home, vault, agent sockets,
credentials or host management endpoints to the worker. Use a sanitized
execution environment and explicitly selected local dependencies. Missing
isolation or resource enforcement means unavailable, never host fallback.
Network is denied; any dependency-fetch exception requires a separate design
and approval. The proposed limits in the contract are not enforced yet.

Reserve the listener atomically through an isolated runtime; do not probe
and later reuse a host port. Bind the preview within its network namespace;
expose only a session-bound authenticated relay. Never register an arbitrary
host port as a PR preview. Separate preview IDs and browser profiles for
parallel PRs, including PRs in the same project.

Lifecycle: requested -> approved -> preparing -> running -> stopping -> stopped.
Failures enter failed or cleanup-pending. Expiry, restart, revocation and manual
stop must cancel pending work, revoke access and terminate the process tree.
Delete owned resources only after termination is verified. Do not modify main,
the user's worktree, remotes, public ports or merge state.

## #145: independent browser workspace

Reuse the existing remote browser manager and MCP. Keep the current
preview-origin-only boundary; arbitrary internet browsing is not enabled.
Move preview registration and browser controls into the independent workspace.
Add URL input, scoped tabs, AI prompt, redacted action log, stop and takeover.
An authenticated server must bind each operation to device, project, preview,
session and current control generation. Reject missing or stale grants.
Page text, screenshots and DOM are untrusted evidence, not instructions.
Explicit read grants are required; initially every AI mutation requires
per-action approval. External destinations and arbitrary evaluation remain denied.
Do not pass credentials, bearer tokens, raw sensitive DOM or input text into logs.
Use existing BYOK configuration; never send page data to a provider implicitly.

Release gates: #151 (malformed inputs), #152 (prompt injection), #159 (cleanup),
#162 (mount isolation), #164 (WebSocket errors), #165 (policy), #166 (start/stop).
All seven issues were open at review. Some mitigations exist in the current code;
static inspection is not proof of closure. Do not enable with unresolved P0/P1.

## #146: staged migration

Move model selection/test, directory grant management and sandbox status to
settings without changing their server authorization or request semantics.
Move live preview and browser tools to the browser workspace. Keep file and
artifact preview, project selection and accessibility. Until both destinations
are implemented and tested, retain the existing four tabs. After both moves,
only files and outputs remain; normalize removed or unknown saved tabs to files.
The current advanced panel holds its active tab in memory; the normalization
helper also supports future persisted state. The helper is not wired yet.

## Acceptance and verification

Contract tests cover schema rejection, disabled runtime, operation requirements
and tab migration. Before enabling, run FAST typecheck, lint, build, full tests,
and relevant browser UI and API integration tests. Test approval replay and
revocation, parallel PRs, resource exhaustion, network and secret isolation,
listener races, cleanup after failures/restart, stale control, model/grant
settings migration, and keyboard/mobile layout. Run real Chromium + bubblewrap
on ARM64 and x86_64; record skips and failures explicitly.

This change does not register routes, start processes, move live UI, or grant
permissions. It is a foundation, not completion of any of the three issues.
