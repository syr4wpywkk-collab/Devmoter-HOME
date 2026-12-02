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
3. **Architecture** – deterministic weighted scoring over security, performance, memory, storage, development efficiency, maintainability, license, cross-platform and self-host fit. Rule-base scores stay local; the weighted sum uses the shared `@devmoter/decision-engine` (`weighted-sum`). Weights are adjustable in the UI. The chosen stack is checked against the framework allowlist, license metadata and what this host can build. Jev/Decide AI review is not available in HOME yet, and the UI says so.
4. **Application Manifest** – the single source for permissions, allowed origins, exposure, secrets (references only), frameworks, dependencies and licenses. It is validated fail-closed.
5. **Approval** – nothing is generated, built or started until the user approves the exact manifest hash. Adding permissions, origins, secrets or storage invalidates the approval.
6. **Generation** – Simple Wrapper, Enhanced Wrapper (local bookmarks in a per-app SQLite file) and API Native (GET operations, through a local gateway). Every app gets a PWA shell; Tauri 2 and Electron projects are exported as source; Android and iOS projects are generated for the `android` / `ios` targets.
7. **Security scan → build → local start → smoke check** – builds are staged and only replace the current build when every check passes; a failed build keeps the previous one. Apps run on `127.0.0.1:47100-47199`.
8. **Manage** – start / stop / restart, logs, build history and rollback, source export (`.tar.gz`), backup, quarantine, and deletion that keeps data unless you also ask to delete it (typed confirmation).

Not in this MVP (shown as planned or not-integrated): Hybrid / Full Application / Service Integration modes, visual designer, Hono / FastAPI / Axum backends, PostgreSQL / DuckDB / Valkey, AI review via Jev/Decide, permissioned DevAgent invocation, Security Agent permission grants and shared audit ingestion, BASE artifact import, Tauri/Electron binary builds, signed release APKs, IPA builds triggered from Wrapper, and any external publication. Terms of the target service are shown as a notice and never stop the pipeline (the user is responsible for them).

## HOME integration and Security Agent

Wrapper publishes `devmoter.module.json` and contract-v1 read-only endpoints under `/v1`: `/v1/integration/health`, `/readiness`, `/capabilities`, `/summary`, plus `/v1/apps` for generated-application state. Health/readiness/capabilities carry only safe metadata. Summary and app state require a caller-presented Security Agent service token for `service:home`; Wrapper validates it on every request through loopback `/v1/check`, rate-limits attempts, never caches positive decisions and fails closed when authentication is unavailable.

Optional Security Agent configuration:

| Variable | Notes |
| --- | --- |
| `DEVMOTER_SECURITY_AGENT_URL` | Bare loopback origin such as `http://127.0.0.1:8777`. If unset, Wrapper keeps the legacy local approval controls and reports integration authentication as unavailable. |
| `DEVMOTER_WRAPPER_SECURITY_AGENT_TOKEN` / `DEVMOTER_WRAPPER_SECURITY_AGENT_TOKEN_FILE` | Service token issued for `service:wrapper` (`devmoter-security service issue --principal service:wrapper`). The generic `DEVMOTER_SECURITY_AGENT_TOKEN(_FILE)` is also accepted as a fallback. Owner API tokens are not accepted as service identity. |

When configured, mutating/executing control operations are checked against Security Agent countermeasures as `service:wrapper`; an unreachable agent refuses those operations. API Native secrets may use either the existing `env:NAME` reference or a broker lease reference (`broker:lease_<id>`) with exact lease metadata. Only a `delivery: "value"` lease for holder `service:wrapper`, purpose `API Native gateway authentication`, the API origin and the declared operation can deliver the value; Wrapper places it only in the generated gateway child-process environment. Secret values are never written to manifests, generated source, logs, integration responses or Git.

The permissioned DevAgent generation envelope, Security Agent grant/audit forwarding, and BASE artifact linkage are deliberately **not integrated** because their shared contracts are deferred. Requirements are documented in [docs/integration-contract-requirements.md](docs/integration-contract-requirements.md).

## Mobile (Android APK / iOS)

- **Android**: a plain Gradle project on the platform WebView (no AndroidX, no third-party code). On the app page, **APK をビルド** runs `gradle assembleDebug` inside bubblewrap (project copy writable, Android SDK read-only, network only for Maven downloads, Gradle/Android caches under the data directory) and offers the debug APK for download. Needs `ANDROID_HOME` (platforms;android-35, build-tools;35.0.0), JDK 17 and Gradle ≥ 8.9 (`DEVMOTER_GRADLE` or PATH). Loopback targets are rewritten to `10.0.2.2` so the emulator reaches the host.
- **iOS**: a UIKit + WKWebView Xcode project is generated on any OS; **iOS プロジェクトを書き出す** downloads it with `ci/build-ipa.sh` (unsigned IPA: `CODE_SIGNING_ALLOWED=NO`, re-sign with SideStore/AltStore or your own certificate) and configs for each IPA build target (`src/ios/build-targets.ts`): GitHub Actions macOS runner (`workflow_dispatch`), Codemagic, or your own Mac. Wrapper never triggers a remote build; one-click builds on a registered Mac (`DEVMOTER_IOS_MAC_HOST`) are the next step.

## Security model

- Wrapper and every generated app bind to `127.0.0.1`; Host headers are pinned (DNS rebinding returns 421).
- The control API requires a per-process CSRF token, same-origin requests and rejects cross-site `Sec-Fetch-Site`, so a generated app or remote page cannot drive it.
- The analyzer and API gateway refuse link-local, metadata, multicast and reserved addresses, embedded credentials and unsafe redirects; private and loopback targets need explicit opt-in.
- Remote content is untrusted: the PWA shell frames it with a restrictive `sandbox` and CSP; the Electron project has no preload or IPC, `contextIsolation`, `sandbox`, no Node integration, denied permissions and a navigation allowlist; the Tauri project has an empty capability list, no global Tauri object and an `on_navigation` allowlist.
- Generated backends run only inside bubblewrap (cleared environment, read-only source, separate data mount, resource limits). If bubblewrap is unavailable the app is refused, never run unsandboxed.
- API keys exist only in the gateway process environment, whether supplied through `env:` or a Security Agent broker value lease. They are never written to the manifest, generated source, logs or responses; a key echoed by the upstream API is redacted.
- Generated output is scanned before it is written; credential-like text, missing CSP, wildcard frames, non-loopback servers, Electron/Tauri privilege escalation and secret values block the build.

## Verified environments

- Linux x86_64, Node 22.23: full test suite including bubblewrap sandbox tests.
- Linux arm64 (Docker + QEMU user-mode, `node:22-bookworm-slim`): the suite passes; the three tests that need a working bubblewrap sandbox are skipped because QEMU user-mode cannot create user namespaces, and Wrapper correctly refuses backend apps there. Sandboxed runtime on real arm64 hardware is not yet verified.

- Android: a debug APK built from Wrapper's UI/API for a self-made sample service installed and launched on the Android 15 emulator (x86_64).
- iOS: the generated project was parsed (pbxproj, Info.plist, scheme, CI YAML, `sh -n`) on Linux; no IPA has been built yet (needs macOS).

Tauri and Electron binaries are not built by Wrapper; their projects are exported with `BUILD.md` instructions.

## OSS and licenses

See [docs/OSS_LICENSES.md](docs/OSS_LICENSES.md). Wrapper is first-party HOME source rather than an imported upstream snapshot; its machine-readable origin record is [PROVENANCE.json](PROVENANCE.json).
