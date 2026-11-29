# DevMoter Wrapper (Phase 0–1 MVP)

Wrapper turns an existing web service or an OpenAPI-described API into an app that runs on your own machine.
Source, data, builds and the running app stay local; nothing is published externally.

| Part | Path |
| --- | --- |
| Service (HTTP API, generator, builder, local deploy) | `modules/wrapper` |
| UI (React + Vite) | `apps/wrapper` |
| Shared contracts (Application Manifest, framework allowlist) | `packages/wrapper-contracts` |
| Chart geometry (bar / radar / pie) | `packages/visualization` |

## Run

Requires Node.js ≥ 22.18 (TypeScript is run directly), Linux with `bwrap` (bubblewrap) for apps that need a local backend, and `tar`.

```sh
cd apps/wrapper && npm ci && npm run build      # UI → apps/wrapper/dist
cd ../../modules/wrapper && npm ci && npm start  # http://127.0.0.1:8791/
```

| Variable | Default | Notes |
| --- | --- | --- |
| `DEVMOTER_WRAPPER_PORT` | `8791` | |
| `DEVMOTER_WRAPPER_HOST` | `127.0.0.1` | Only loopback is accepted; anything else refuses to start. |
| `DEVMOTER_WRAPPER_DATA_DIR` | `$XDG_DATA_HOME/devmoter-home/wrapper` | Apps, builds, exports, activity log. |
| `DEVMOTER_WRAPPER_UI_DIST` | `apps/wrapper/dist` | |
| API keys | — | Put them in the environment under the name the app's secret reference uses (`env:ITEMS_API_KEY`). Only the app's local gateway process receives them. |

Tests: `npm test` (Node test runner, mock sites and APIs, real bubblewrap when present) and `npm run typecheck`.

## What the MVP does

1. **Input** – URL or OpenAPI/Swagger URL, requirements text, output targets, optional bookmarks, theme and window settings.
2. **Service analysis** – static fetch of the page and its web manifest through a guarded fetcher (no JavaScript is executed; all fetched text is untrusted data). Reports title, navigation, responsive viewport, PWA signals, frame-embedding headers, auth hints, API hints, external hosts, terms links and the analysis limits.
3. **Architecture** – deterministic weighted scoring over security, performance, memory, storage, development efficiency, maintainability, license, cross-platform and self-host fit. Weights are adjustable in the UI. The chosen stack is checked against the framework allowlist, license metadata and what this host can build. Jev/Decide is not available in HOME yet, so local rules decide and the UI says so.
4. **Application Manifest** – the single source for permissions, allowed origins, exposure, secrets (references only), frameworks, dependencies and licenses. It is validated fail-closed.
5. **Approval** – nothing is generated, built or started until the user approves the exact manifest hash. Adding permissions, origins, secrets or storage invalidates the approval.
6. **Generation** – Simple Wrapper, Enhanced Wrapper (local bookmarks in a per-app SQLite file) and API Native (GET operations, through a local gateway). Every app gets a PWA shell; Tauri 2 and Electron projects are exported as source.
7. **Security scan → build → local start → smoke check** – builds are staged and only replace the current build when every check passes; a failed build keeps the previous one. Apps run on `127.0.0.1:47100-47199`.
8. **Manage** – start / stop / restart, logs, build history and rollback, source export (`.tar.gz`), backup, quarantine, and deletion that keeps data unless you also ask to delete it (typed confirmation).

Not in this MVP (shown as planned in the UI): Hybrid / Full Application / Service Integration modes, visual designer, Hono / FastAPI / Axum backends, PostgreSQL / DuckDB / Valkey, AI review via Jev/Decide, Security Agent runtime integration, native desktop/mobile builds on this host, and any external publication.

## Security model

- Wrapper and every generated app bind to `127.0.0.1`; Host headers are pinned (DNS rebinding returns 421).
- The control API requires a per-process CSRF token, same-origin requests and rejects cross-site `Sec-Fetch-Site`, so a generated app or remote page cannot drive it.
- The analyzer and API gateway refuse link-local, metadata, multicast and reserved addresses, embedded credentials and unsafe redirects; private and loopback targets need explicit opt-in.
- Remote content is untrusted: the PWA shell frames it with a restrictive `sandbox` and CSP; the Electron project has no preload or IPC, `contextIsolation`, `sandbox`, no Node integration, denied permissions and a navigation allowlist; the Tauri project has an empty capability list, no global Tauri object and an `on_navigation` allowlist.
- Generated backends run only inside bubblewrap (cleared environment, read-only source, separate data mount, resource limits). If bubblewrap is unavailable the app is refused, never run unsandboxed.
- API keys exist only in the gateway process environment. They are never written to the manifest, generated source, logs or responses; a key echoed by the upstream API is redacted.
- Generated output is scanned before it is written; credential-like text, missing CSP, wildcard frames, non-loopback servers, Electron/Tauri privilege escalation and secret values block the build.

## Verified environments

- Linux x86_64, Node 22.23: full test suite including bubblewrap sandbox tests.
- Linux arm64 (Docker + QEMU user-mode, `node:22-bookworm-slim`): the suite passes; the three tests that need a working bubblewrap sandbox are skipped because QEMU user-mode cannot create user namespaces, and Wrapper correctly refuses backend apps there. Sandboxed runtime on real arm64 hardware is not yet verified.

Tauri, Electron, Android and iOS binaries are not built by this MVP; their projects are exported with `BUILD.md` instructions.

## OSS and licenses

See [docs/OSS_LICENSES.md](docs/OSS_LICENSES.md).
