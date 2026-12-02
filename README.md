# Devmoter-HOME

DevMoter HOME is the single entry point for every DevMoter product: a self-hosted, local-first home dashboard that shows the real state of each module and never claims more than it can verify.

> 「セルフホストにより外部に晒さない。」 — HOME listens on loopback only, sends no telemetry and loads nothing from external CDNs, fonts or analytics.

## Quick start (HOME only)

Requires Node.js 22.18 or later (TypeScript runs natively through Node's type stripping). Only HOME's own workspaces are installed; module dependencies under `modules/` are untouched.

```bash
npm ci                 # installs HOME + packages/* only (~30 packages, install scripts disabled via .npmrc)
npm run dev            # Vite dev server + HOME API on http://127.0.0.1:5178
```

Production-style run:

```bash
npm run build          # builds apps/home/dist
npm run start          # serves UI + API on http://127.0.0.1:8790
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Dev server with hot reload; the read-only API runs inside Vite (one process). |
| `npm run build` | Builds `index.html` and the standalone `recovery.html`. |
| `npm run start` | Node HTTP server for the built UI and the API (no extra dependencies). |
| `npm run typecheck` | `tsc` over HOME and `packages/*`. |
| `npm test` | `node --test` unit and HTTP tests. |
| `npm run check` | typecheck + test + build. |

### Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `DEVMOTER_HOME_HOST` | `127.0.0.1` | Must be a loopback address (`127.0.0.0/8`, `::1`, `localhost`); anything else is refused at startup. |
| `DEVMOTER_HOME_PORT` | `8790` | Chosen so it does not collide with FAST / BASE (`8787`). |
| `DEVMOTER_HOME_FAST_URL` | unset | Loopback base URL of a running FAST, e.g. `http://127.0.0.1:8787`. HOME probes `GET /api/health`. |
| `DEVMOTER_HOME_BASE_URL` | unset | Loopback base URL of a running BASE. HOME probes `GET /v1/health`. Give BASE its own port if FAST already uses 8787. |
| `DEVMOTER_HOME_WRAPPER_URL` | unset | Loopback base URL of a running Wrapper (default service port `8791`). HOME probes `GET /v1/integration/health` and reads declared integration endpoints. |
| `DEVMOTER_HOME_SECURITY_URL` | unset | Loopback base URL of `devmoter-security serve` (default `http://127.0.0.1:8795`). HOME reads `GET /v1/posture`. |
| `DEVMOTER_HOME_AUTH` | `off` | `required` makes every API call except `/health` and `/auth/*` need a sign-in with a Security Agent account (`devmoter security identity init --user U`). The session token lives only in an `HttpOnly; SameSite=Strict` cookie; POSTs need a same-origin JSON request. If the agent is unreachable, signed-in requests get 503 (fail closed). |
| `DEVMOTER_HOME_SECURITY_TOKEN_FILE` | `$DEVMOTER_SECURITY_DIR/api-token` (default `~/.devmoter/security/api-token`) | Owner-only API token created by `devmoter-security serve`; sent as `Authorization: Bearer` to `/v1/posture` and never forwarded to the UI. |
| `DEVMOTER_HOME_SERVICE_TOKEN_FILE` | unset in development; `~/.config/devmoter-home/service-tokens/home.token` in the managed unit | File containing a Security Agent `service:home` token (`dsasvc_` + 64 lowercase hex chars, 0600). Used only server-to-server for declared `service-token` integration endpoints. Owner API tokens and other bearer values are rejected. |
| `DEVMOTER_HOME_ALLOWED_HOSTS` | unset | Comma-separated exact DNS names (e.g. your Tailscale Serve name `pc.tailnet.ts.net`) accepted in the `Host` header besides loopback names. Wildcards, IPs and ports are refused at startup. The server still binds to loopback only. |

To use HOME from another device, forward the port over SSH (`ssh -L 8790:127.0.0.1:8790 host`); do not expose it publicly.

## Run as a service with `devmoter`

On the PC that runs HOME (needs a systemd user session):

```bash
cd ~/Devmoter-HOME
bash scripts/install-command.sh   # installs the `devmoter` command (replaces an old FAST one)
devmoter                          # backup → latest main → npm ci/build if needed → restart
```

`devmoter` installs and restarts two user units: `devmoter-security.service` (the Security Agent,
the Security Agent API on `127.0.0.1:8795`) and `devmoter-home.service` (HOME on `127.0.0.1:8788`,
with `DEVMOTER_HOME_SECURITY_URL=http://127.0.0.1:8795`). It stops and disables `devmoter-fast.service`
only when FAST uses the same port.

The Security Agent is built from `modules/security-agent` by `scripts/build-security-agent.sh` only when
its sources change. It uses `cargo` from PATH or `~/.cargo/bin`; without one it installs Rust with
rustup (`--profile minimal`, checksum-verified, about 700 MB in `~/.rustup` and `~/.cargo`; set
`DEVMOTER_INSTALL_RUST=0` to refuse). The binaries go to `~/.local/share/devmoter-home/bin`, and the
build directory (about 250 MB, needs 1.5 GB free) is deleted afterwards. A C compiler is needed
(`sudo apt-get install -y build-essential`). `DEVMOTER_SECURITY_AGENT=off` skips it.

Settings live in `~/.config/devmoter-home/env` (`KEY=value`); the installer writes this PC's Tailscale
name there as commented-out lines. `devmoter` refuses `DEVMOTER_HOME_ALLOWED_HOSTS` without
`DEVMOTER_HOME_AUTH=required`, and `required` without the Security Agent. Run `devmoter` again after
editing. Other subcommands: `devmoter status`, `devmoter logs`, `devmoter stop`,
`devmoter security …` (agent CLI with the same settings) and `devmoter recovery …`.

On the first run, `devmoter` scans the checkout with the Security Agent when no scan state exists.
The scan is local-only; missing optional scanners are recorded as `not_scanned`, not as clean. An unreadable
existing report is preserved for inspection rather than overwritten. Recovery keys
and the Vault are never created automatically because their key material and passphrase belong to the owner:
the final setup notes point to `devmoter recovery key init` and `devmoter security vault init` while they are
missing.

Sign-in over Tailscale:

```bash
cat >> ~/.config/devmoter-home/env <<'ENV'
DEVMOTER_HOME_AUTH=required
DEVMOTER_HOME_ALLOWED_HOSTS=your-pc.your-tailnet.ts.net
ENV
devmoter                                          # builds + starts the Security Agent, then HOME
devmoter security identity init --user NAME       # first account (prompts for a password)
tailscale serve --bg http://127.0.0.1:8788        # https://your-pc.your-tailnet.ts.net/ → HOME
```


FAST's canonical capabilities and operational summary are intentionally protected. The managed installer provisions separate, narrowly scoped Security Agent credentials for HOME and each enabled module. The owner can explicitly re-run the same provisioning path:

```bash
bash scripts/setup-integration-service-auth.sh
```

The canonical token files are under `~/.config/devmoter-home/service-tokens/` (0600). Existing valid credentials are reused; token values are never printed. The FAST sign-in scope is enabled only by the separate explicit owner setting. HOME never falls back to the owner token or disables authentication if the module rejects a service credential. An installation using the earlier `home-service-token`, `fast-service-token` or `integration-service-auth.env` files must review and explicitly revoke unused legacy credentials; the managed units no longer read those legacy files. The helper does not start services or delete old files.

### Modules started with HOME

`devmoter` also prepares and starts FAST, BASE, Agent and Wrapper (`scripts/setup-modules.sh`, which reinstalls
or rebuilds a module only when its lockfile or sources changed). A module that cannot be prepared is
skipped with a message; HOME still starts. Office and Math Engine are libraries, not services: Office's
engines are built into FAST, so they run inside FAST.

| Unit | Port | What it runs |
|---|---|---|
| `devmoter-home-fast.service` | 8787 | `modules/fast` (needs `opencode` and `codex`: `npm i -g --prefix ~/.npm-global opencode-ai @openai/codex`). Replaces the old `devmoter-fast.service`. |
| `devmoter-home-base.service` | 8796 | `modules/base` with the SQLite engine; config `~/.config/devmoter-home/base.config.json`, data in `~/.local/share/devmoter-home/base/`. |
| `devmoter-home-hermes.service` | 8642 | Hermes API server from `modules/devagent` (`setup-hermes.sh --runtime-only`, about 2.3 GB; skipped below 3 GB free). |
| `devmoter-home-agent.service` | 8650 | `apps/agent` control plane, talking to Hermes with a random key in `~/.config/devmoter-home/{hermes,agent}.env`. |
| `devmoter-home-wrapper.service` | 8791 | `modules/wrapper` service plus the prebuilt `apps/wrapper` operator UI; generated-app data stays in `~/.local/share/devmoter-home/wrapper/`. |

All bind to 127.0.0.1, and HOME's `DEVMOTER_HOME_{FAST,BASE,AGENT,WRAPPER}_URL` point at them. Choose modules
with `DEVMOTER_HOME_MODULES=fast,base` (or `none`) in `~/.config/devmoter-home/env`;
`devmoter logs fast|base|agent|wrapper` shows one module's log.

## Layout

```
apps/home/              HOME application (React 19 + TypeScript + Vite)
  src/                  components, layouts, pages, features, hooks, services, types, styles, i18n
  server/               loopback-only Node server and read-only API
  recovery.html         standalone recovery guidance (no JS, no login)
  test/                 node:test suites
packages/contracts/     shared types plus the module integration wire contracts/schemas
packages/module-registry/  ModuleDefinition / ModuleRegistry, active modules and dependency validation
packages/ui/            local icon set and small UI primitives
modules/                imported product sources (not built or bundled by HOME)
```

## Module Registry

Each module is a `ModuleDefinition` (`packages/module-registry/src/types.ts`): id, nav section, icon, localized description, directory, kind (`service` / `library` / `sources-only`), optional version source, optional loopback health probe, manual start hint, capabilities (`available` or `planned`) and runtime dependencies. Adding an active module means appending one definition to `builtinModules`; the launcher, navigation, command palette and module page pick it up without layout changes. The registry rejects duplicate ids, nav sections, unsafe directories, health paths, invalid dependency graphs and unavailable dependency capabilities. The cross-module wire contract and module-owner adoption procedure live in `packages/contracts/INTEGRATION.md`.

Module states come from facts, never from guesses:

| State | When |
| --- | --- |
| Running | The loopback health endpoint answered (401/403 counts as running, details withheld), or it timed out while the port still accepts connections ("health check did not finish"). |
| Stopped | Connection refused on the configured endpoint. |
| Unavailable | Library without its own process, or no endpoint configured. |
| Error | Bad response, timeout with nothing listening, or a non-loopback endpoint was configured (refused, never contacted). |
| Not Integrated | Directory missing from the checkout, or only upstream sources are present. |

### Current module connection status

| Module | Directory | HOME status |
| --- | --- | --- |
| DevMoter FAST | `modules/fast` | Probed via `DEVMOTER_HOME_FAST_URL` → `/api/health` (version reported). |
| Devv-Agent | `apps/agent` control plane, `modules/devagent` agent runtime | Not Integrated into contract v1 on `main`; the existing manifest is provisional and owner reconciliation is tracked by the integration PRs. |
| DevMoter BASE | `modules/base` | Probed via `DEVMOTER_HOME_BASE_URL` → `/v1/health`. |
| DevMoter Office | `modules/office` | Library (format engines); shown as Unavailable as a standalone runtime. |
| Math Engine | `modules/math-engine` | Rust library / CLI / WASM; shown as Unavailable as a standalone runtime. |
| Security Agent | `modules/security-agent` | Probed via `DEVMOTER_HOME_SECURITY_URL` → `/v1/health`; HOME reads `/v1/posture` (scan coverage, findings without secret values, audit chain, recovery keys). |
| DevMoter Wrapper | `modules/wrapper` | Probed via `DEVMOTER_HOME_WRAPPER_URL` → `/v1/integration/health`; service-token-protected summary/application state is read only when the owner configures `service:home` credentials. |

The HOME UI/API never starts, stops or executes modules; module pages show the manual start command as guidance. The separate `devmoter` orchestrator can install and control the systemd user units listed above.

## Integration QA and target topology

The target integrated topology keeps execution separated while HOME presents one read-only operational view:

```text
                 loopback only, no telemetry
┌─────────┐   HTTPS/SSH/Tailscale termination outside HOME   ┌────────────┐
│ Browser │ ───────────────────────────────────────────────▶ │ DevMoter   │
└─────────┘                                                  │ HOME       │
                                                             └─────┬──────┘
                                                                   │ validated, bounded probes
        ┌───────────────────────┬───────────────────────┬─────────┼─────────┬────────────────┐
        ▼                       ▼                       ▼         ▼         ▼
┌───────────────┐     ┌────────────────┐     ┌────────────────┐ ┌────────┐ ┌───────────────┐
│ Security Agent│     │ DevAgent/Hermes│     │ FAST           │ │ BASE   │ │ Wrapper       │
│ auth/secrets/ │     │ run control    │     │ workspace/AI   │ │ data   │ │ app generator │
│ countermeas.  │     └────────────────┘     └───────┬────────┘ └────────┘ └───────────────┘
└───────────────┘                                    │ in-process libraries
                                              ┌──────┴───────┐
                                              ▼              ▼
                                       ┌────────────┐  ┌────────────┐
                                       │ Office     │  │ Math Engine│
                                       │ libraries  │  │ Rust/WASM  │
                                       └────────────┘  └────────────┘
```

This is the target and verification model, not a claim that every integration PR is merged. The QA-owned harness and gate criteria are documented in `docs/qa/integration-qa-plan.md`.

Useful QA commands:

```bash
npm run check                                               # HOME + contracts + QA regression tests
node packages/integration-qa/src/cli.ts audit --root .      # lenient pre-merge static audit
node packages/integration-qa/src/cli.ts audit --root . --require-manifests  # post-adoption gate
```

The integration CI workflow runs HOME/contract/QA checks on x86_64 and ARM64 runners. Before all module PRs merge, missing contract adoption is reported as a warning rather than silently treated as success.

## Security decisions

- Loopback-only bind, enforced in config; `Host` header checked on every request (DNS-rebinding guard, `421` otherwise).
- API is read-only (`GET`/`HEAD`, `405` for anything else); there is no command-execution or Docker endpoint.
- Health probes go only to loopback URLs without credentials, with a 1.5 s timeout (per-module override up to 4 s; FAST uses 4 s because its health waits on its backend checks), no redirects and a 64 KiB response cap. Only a sanitized version string is read; upstream text is never forwarded.
- Strict CSP (`default-src 'self'`, no inline script/style), `nosniff`, `no-referrer`, `frame-ancestors 'none'`, COOP/CORP, Permissions-Policy. React renders text only; no `dangerouslySetInnerHTML`.
- No secrets reach the frontend; `localStorage` holds only theme, locale and sidebar state, and unknown keys are dropped on read.
- Without a connected Security Agent the assessment is always "unknown"; HOME's self-checks describe HOME itself, not the whole system. With an agent, "ok" needs every scanner to have fully covered its target with no findings and an intact audit chain; a missing or failed scanner keeps it "unknown". The agent's report is validated field by field (512 KiB cap) and rejected whole if anything is malformed.
- Recovery guidance (`/recovery`) is a static page that works without JavaScript or login; privileged steps must be done on the host with separate identity verification.
- Telemetry is disabled; system fonts and a local SVG icon set mean nothing is fetched from outside.

## Not implemented yet

Per-user authorization beyond the current owner sign-in model, stable cross-module project / AI-session / agent-task references, direct execution of most quick actions (shown as "Planned" guidance links to existing screens), backup/restore execution from HOME, canonical Devv-Agent contract-v1 health reporting, and starting modules from the HOME UI. Integration endpoints in unmerged module PRs are likewise not available merely because this documentation describes the target topology.

See `docs/integration-phase-0.md` for the source import process.


### Tailscale: FAST完全版（別ホスト名）
HOMEとFASTはCookie隔離のため別のDNSホスト名を使います。既存のHOMEノードとは別の、同一ホスト上の専用Tailscaleノード（別tailscaledソケット、登録済み）が必要です。手順は [FAST専用Tailnet接続](docs/fast-tailnet.ja.md) を参照してください。既定のTailscaleノードの設定やFunnelは変更しません。
