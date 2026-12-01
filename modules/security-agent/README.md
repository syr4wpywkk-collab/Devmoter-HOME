# DevMoter Security Agent

Deterministic Security Core for the DevMoter ecosystem. Phase 0–1: shared
contracts, permission engine, operation authorization, common audit log,
identity/session contracts, incident and countermeasure policy, and an
independent recovery CLI. Local-first, no telemetry, no network.

| Path | What |
|---|---|
| `core/` (`dsa-core`) | Rust Security Core: `permissions`, `authz`, `audit`, `identity`, `secrets`, `vault`, `recovery`, `incident`, `countermeasures`, `detection`, `isolation` |
| `agent/` (`devmoter-security`) | Runtime: `scan` (Betterleaks, ast-grep, CrowdSec adapters + DevMoter git/listener rules + runtime detection over the audit log), `serve` (loopback posture, `/v1/check`, `/v1/auth` and `/v1/vault` API, default `127.0.0.1:8795`), `status`, `vault`, `incident`, `counter`, `identity`, `service` |
| `recovery-cli/` (`devmoter-recovery`) | Offline recovery: `guide`, `doctor`, `password`, `passphrase`, `key init/test/add/rotate/revoke`, `audit verify`, `account reset --user U [--clear-mfa] [--generate]` (recovery-key sign-in recovery: new password, lockout cleared, all the account's sessions ended, second factor optionally removed; works with the agent and HOME down), `backup create` (the DevMoter data dir by default, plus consistent `--sqlite`/`--postgres` dumps; result recorded for `doctor`), `backup schedule --every hourly|daily|weekly` (systemd user timer running `backup run-scheduled`), `backup forget` (retention preview; `--apply` with the key prunes), `backup diff`, `restore preview` (snapshot vs live dir), `restore`, `restore test` (restores into a fresh dir under the state dir and records the result for `doctor`) |
| `../../packages/security-contracts/` | JSON contracts shared with HOME/FAST/BASE and the CASL adapter |
| `docs/` | OSS survey, threat model, invariants |
| `upstream/SOURCES.tsv` | Pinned upstream OSS |

```sh
cargo test                      # unit, property, contract and CLI tests
cargo clippy --all-targets -- -D warnings
cargo run -p devmoter-recovery -- guide
```

Recovery state lives in `~/.devmoter/recovery` (override with
`DEVMOTER_RECOVERY_DIR`). `backup`/`restore` call a local `rustic` binary;
when it is missing, `doctor` says so and nothing is reported as backed up. Backup
and schedule records also carry the protected paths and a metadata-only measured
size, which HOME displays as protection scope and capacity; unreadable entries
make the estimate explicitly incomplete rather than exact.

## Connecting HOME

```sh
cargo run --release -p devmoter-security -- scan --root ../..
cargo run --release -p devmoter-security -- serve        # 127.0.0.1:8795
DEVMOTER_HOME_SECURITY_URL=http://127.0.0.1:8795 npm run dev   # in the repo root
```

Scanners run only if installed (`betterleaks`, `ast-grep`, `cscli`); a
missing or failing scanner is reported as `not_scanned` / `failed`, and HOME
then keeps the assessment at "unknown". Betterleaks always runs with
`--redact` and without validation; only `PATH` and `HOME` are passed to
scanners. Bundled ast-grep rules are in `agent/rules/ast-grep/`. Scan state
lives in `~/.devmoter/security` (`DEVMOTER_SECURITY_DIR`). The command prints
the canonical scan target before it starts and a completion line with the UTC
time, elapsed seconds, scanner counts, findings and truncation count, so the
scope and local load of a run are visible in the terminal.

`scan` also runs runtime detection (`dsa_rule.runtime`) over the last 24 h
of the audit log: failed sign-ins per account (10 within 15 min) and across
accounts (25 within 15 min), permission and lease changes, released
countermeasures and disabled MFA, modules stopped (`*.stop`/`*.disable`),
configuration changes (`config.*`, `vault_rotate`), and API use per principal
(120 calls or 10 denied calls within 10 min). Records from AI principals
(Agent events) are reported one severity higher. No audit log yet is
`not_scanned`; a chain that does not verify is `failed`.

## Vault

```sh
devmoter security vault init                  # asks for a passphrase (12+ chars)
devmoter security vault add --name openai --category ai_api_key [--generate] [--expires-days 90]
devmoter security vault list                  # metadata only
devmoter security vault reveal --id sec_...   # asks for the passphrase again
devmoter security vault revoke --id sec_...   # record is kept, value can no longer be read
devmoter security vault rotate                # new data key, every entry re-encrypted
devmoter security vault passwd
```

In a source checkout without the `devmoter` command, replace `devmoter security` with `devmoter-security`.
The passphrase is required to decrypt the data key; losing it makes the stored values unrecoverable.

`~/.devmoter/security/vault.json` (mode 0600) holds only ciphertext:
XChaCha20-Poly1305 entries under a random data key, which is wrapped by an
Argon2id key derived from the passphrase. Entry id, category and key
generation are bound as associated data. AI principals never receive values
(they use the Secret Broker); the audit log records ids, never values.

`serve` can also hold the vault unlocked for the Secret Broker, behind the API
token and a signed-in session (`X-DevMoter-Session`):

| Route | |
|---|---|
| `GET /v1/vault/status` | `initialized`, `locked`, `idle_ms`, `locks_at` |
| `POST /v1/vault/unlock` `{"passphrase"}` | 5 wrong passphrases refuse unlocking for 15 minutes (429) |
| `POST /v1/vault/lock` | drops the key now |
| `GET /v1/vault/secrets` | metadata only, readable while locked |

The data key exists only in the agent's memory and is zeroed when it locks:
after `DEVMOTER_VAULT_IDLE_MINUTES` (1-60, default 5) without use (a timer
checks every 5 s), on `lock`, when the unlocking session signs out, when a
countermeasure blocks its user, when defense state is unreadable, when the
data key is rotated on disk, and when the agent stops. No route returns values.

### Secret Broker

A signed-in human whose session used MFA grants a service a lease. The
service sends its request through the Agent with its own service token
(`devmoter-security service issue`); the Agent adds the value and sends it to
the lease's destination, so the service never holds it. Point an API client's
base URL at `http://127.0.0.1:<port>/v1/broker/forward/<lease>` plus the
provider's path prefix and use the service token as its API key.

| Route | Caller | |
|---|---|---|
| `GET /v1/vault/leases` | session | leases with state (`active`, `expired`, `used_up`, `revoked`), never values |
| `POST /v1/vault/leases` | session + MFA | `{"secret_id","holder":"service:fast","purpose","destinations":["https://api.openai.com"],"operations":["chat"],"ttl_minutes":60,"max_uses":100,"inject":"bearer","delivery":"proxy"}`; `inject` is `bearer`, `x_api_key` or `x_goog_api_key`; optional `paths` (up to 16 prefixes such as `"/v1/chat/completions"`) limits which paths a forward may name, otherwise any path on the destination; `delivery: "value"` allows `/v1/broker/use` |
| `POST /v1/vault/leases/revoke` `{"id"}` | session | |
| `POST /v1/vault/leases/budget` `{"id","max_uses"}` | session + MFA | change a live lease's use budget, never below its uses so far |
| `GET /v1/permissions` | human session | Permission Center: grants with state (`active`, `expired`, `revoked`; ended grants drop out after 7 days), over-privilege findings, graph, last 200 changes; the first local account (`identity init`) becomes owner on its first visit with a second factor |
| `POST /v1/permissions/grant` | session + MFA | `{"subject":{"kind":"agent","id":"fast/coder-1"},"actions":["read"],"resource":{"kind":"project","id":"home"},"ttl_ms":3600000,"effect":"allow"}`; `ttl_ms` 1 min to 1 year makes it temporary |
| `POST /v1/permissions/revoke` | session + MFA | `{"id"}` (and its delegations) or `{"subject"}` (every root grant of that subject); your own owner grant cannot be revoked |
| `POST /v1/permissions/check` | human session | `{"subject","action","resource","mfa"?}` → the decision the engine would make now |
| `GET/POST/PUT/PATCH/DELETE /v1/broker/forward/<lease>/<path>` | service token as `Authorization: Bearer`, `x-api-key` or `x-goog-api-key` | sent to the lease's destination + `<path>` with the value in the lease's header; only `content-type`, `accept`, `anthropic-*` and `openai-*` request headers pass; no redirects, 120 s timeout, 16 MiB bodies; the answer comes back with the value replaced by `[REDACTED]`. `x-devmoter-destination` / `x-devmoter-operation` pick one when the lease has several |
| `POST /v1/broker/use` | service token | `delivery: "value"` leases only (else 403 `proxy-only`): `{"lease_id","secret_id","purpose","destination","operation"}` → `{"value","uses_left","expires_at"}` |
| `POST /v1/broker/redact` `{"text"}` | service token | secret-shaped tokens, and the values of secrets the caller holds an active lease on, replaced by `[REDACTED]` (body up to 256 KiB) |

A use must match the lease's holder, secret, purpose, destination
(scheme/host/port; https only, http only to loopback) and operation, inside
its expiry (capped at 24 h and at the secret's own expiry) and budget (max
1000). It is refused while the vault is locked (423), while a countermeasure
blocks the service's `secret_access` and while defense state is unreadable.
A forward also needs the service's `network` to be allowed, and its path may not hold `.`/`..` segments or encoded `.`, `/` or `\`. The Agent waits for the whole upstream answer (no streaming yet) and scrubs the value from the answer as sent, JSON-escaped, percent-encoded, hex and base64; an answer that still holds one of those shapes, or comes back compressed, is refused with `502`. One use is spent
before the request leaves the host. Leases are `proxy` unless granted
otherwise (leases from before this field read as `proxy`): the value only goes
to the destination on the wire. With `delivery: "value"` the service receives
the value itself, so what it declares is checked but not enforced. Every use
is audited as `broker.forward` / `broker.use` with the lease, operation,
destination and HTTP status, never the value. `packages/security-contracts`
exports `brokerForwardBase`, `useLeasedSecret` and `redactForAi` (fail
closed: `ok: false` means do not send) for Node products.

## Incidents and countermeasures

```sh
devmoter-security incident open --title "leaked key" --severity high --module fast
devmoter-security incident move --id inc_... --to validating        # then confirmed
devmoter-security incident evidence --id inc_... --file ./log --summary "proxy log"
devmoter-security counter apply --incident inc_... --measure stop_agent --target agent:devv
devmoter-security counter apply --incident inc_... --measure enter_safe_mode --emergency
devmoter-security counter check --principal agent:devv --op tool_execution   # exit 2 when denied
devmoter-security counter release --id cm_... --confirm cm_...
devmoter-security incident resolve --id inc_... --root-cause "..." --impact "..." --actions "..." --prevention "..."
devmoter-security incident report --id inc_... --out ./incident.md          # never overwrites
```

`recovered` and `closed` need a resolution (root cause, impact, actions taken,
prevention) approved by a human with the recovery key, recorded once the
incident has been contained. `incident report` writes the timeline, evidence
digests, countermeasures and resolution as Markdown.

Medium measures need a CONFIRMED incident; high ones need an independent
human approval or `--emergency`. Resolving states (`verified`, `recovered`,
`closed`, `false_positive`), `--emergency` and `release` ask for the offline
recovery key as the second factor. Every change is audited first; if the
audit write fails nothing changes. Evidence is copied read-only to
`evidence/<sha256>`. State lives in `defense.json` / `incidents.json`; an
unreadable `defense.json` makes `check` deny everything except reads.
Products ask the running agent instead of shelling out: `GET /v1/check?principal=KIND:ID&op=OP`
on the `serve` port, with the same bearer token as `/v1/posture`, answers 200 (allowed) or 403
(denied) with the decision as JSON. The state file is re-read on every call, so a measure applied
with `counter apply` takes effect without a restart. Node callers use
`@devmoter/security-contracts/defense-client`, which is opt-in (`DEVMOTER_SECURITY_AGENT_URL`,
`DEVMOTER_SECURITY_AGENT_TOKEN` or `_TOKEN_FILE`) and, once configured, denies everything except
reads when the agent cannot be reached. BASE (`service:base`) and FAST (`agent:fast-codex`) ask it
before running queries and Codex tools.
Give each service its own token instead of the owner's: `devmoter-security service issue
--principal service:base` prints a `dsasvc_` token once (only its SHA-256 digest is kept in
`service-tokens.json`, 0600); `service list` / `service revoke --id ID` manage them. A service
token is accepted on `/v1/check` only for its own principal (`403 other-principal`
otherwise), and `/v1/posture` stays owner-only. A token issued with `--sign-in` can also, on
`/v1/auth`, sign a user in (`login`), check that session (`session`), end it (`logout`) and read
`status` (`403 service-scope` for anything else). The Agent puts the device names it sends in a
namespace derived from its principal and only lets it reach sessions opened there, so it never
sees or ends a session HOME or another service opened. This lets FAST offer sign-in with the
owner's accounts next to its own sign-in methods. Failed sign-ins lock the account for that service
only (same limits as HOME's lockout), so guesses sent through FAST cannot lock you out of HOME.
Give `--sign-in` only to services you trust with your password. An unreadable store accepts no service token.

## Login and sessions
`devmoter-security identity init --user U` creates a local account (Argon2id hash, password read
from the terminal or `DEVMOTER_IDENTITY_PASSWORD_FILE`); `passwd` changes it and ends that user's
sessions; `users`, `sessions`, `revoke (--id ID | --user U --all)` and `activity` manage the rest.
`identity mfa enroll --user U` prints an `otpauth://` URI for an authenticator app (RFC 6238,
SHA-1, 6 digits, 30 s); `mfa confirm --user U` (code read from stdin, never argv) turns it on and ends that user's
password-only sessions; `mfa disable` turns it off. With MFA on, `login` needs `"code"` as well
(`401 mfa-required` / `invalid-code`); a code works once, one step of clock drift is allowed, and
wrong codes count toward the lockout.
Trusted devices: a login with a valid code and `"remember_device": true` also returns a
`device_token` (`dsadev_`, shown once, digest stored). For 30 days the same browser (`"device"`
must match) signs in with the password and `"device_token"` instead of a code (session method
`trusted_device`). `GET devices` / `POST devices/remove` (`{"id"}` or `{"all":true}`) and
`identity devices --user U [remove (--id ID | --all)]` list and forget them; removing one ends
the sessions it opened. A new password (`passwd`, `account reset`) and `mfa confirm`/`disable`
forget every trusted device.
State is `identity.json` (mode 0600) and holds password hashes, session-token digests and the
TOTP secrets (which, unlike passwords, must stay recoverable to check codes).

The `serve` port also answers `/v1/auth/*`, always behind the API bearer token:
`POST login` (`{"user","password","device"?,"code"?,"remember_device"?,"device_token"?}`, returns the session token once), `GET status`,
`GET session`, `POST logout`, `GET sessions`, `POST revoke` (`{"id"}` or `{"all":true,"keep_current"?}`)
`GET activity`, `GET devices`, `POST devices/remove` and the passkey routes below. The session token goes in `X-DevMoter-Session`. Five wrong passwords within
15 minutes lock the account (429); unknown users get the same answer and cost as wrong passwords;
an active countermeasure on `user:U` refuses logins (403) and revokes its sessions for good (at
`counter apply` and `counter release` time, and on any use while it is active; `release` refuses
while `identity.json` cannot be updated); an
unreadable `defense.json` refuses logins and sessions (503) until it is repaired; an unreadable
`identity.json` refuses everything (503). Bodies are capped at 4 KiB. Login activity never records
passwords or tokens.

### Passkeys (WebAuthn)
A signed-in user adds a passkey with `POST passkeys/register/options` (returns `publicKey` for
`navigator.credentials.create`) and `POST passkeys/register` (`{"id","client_data","attestation","name"?}`,
all base64url); with TOTP on, only a session that passed it may add one. `POST passkey/options`
and `POST passkey/login` (`{"id","client_data","authenticator_data","signature","user_handle"?,"device"?}`)
sign in without a user name or password (session method `passkey`, counted as MFA: the
authenticator verifies the user). Checked: challenge (single use, 5 minutes), `type`, origin,
RP ID hash, user presence and verification, ES256 or Ed25519 signature, and the sign counter;
a counter that goes back fails and records `passkey_cloned`. Wrong answers count toward the
lockout. `GET passkeys` / `POST passkeys/remove` (`{"id"}`) list and remove them; removing one
ends the other passkey sessions. `account reset --clear-mfa` removes every passkey.

Where browsers offer passkeys: `https://` with a trusted certificate, or `http://localhost`
(and `*.localhost`). `http://127.0.0.1` and `http://192.168.x.y` are not secure contexts and an
IP address cannot be an RP ID, so open HOME as `http://localhost:8788` for the managed
service (or `http://localhost:8790` when running the development server), and on a private
network give it a name with a certificate (e.g. `https://home.devmoter.lan` from a local CA,
`DEVMOTER_PASSKEY_RP_ID=devmoter.lan`, `DEVMOTER_PASSKEY_ORIGINS=https://home.devmoter.lan`).
HOME compares its exact current serialized origin with that list; an unconfigured origin is
both hidden in the UI and rejected by the agent. `GET status` reports `passkeys.available`,
the RP ID and origins; a misconfigured pair turns passkeys off (503) without affecting passwords.

## Supply chain

`scan` also reads every `package-lock.json` (v2/v3), `Cargo.lock` and `SOURCES.tsv` under the root
(skipping `node_modules`, `target`, `.git`, `dist`, `build`) and reports two scans:

- `supply.licenses`: npm packages whose license expression contains an id the policy denies
  (medium), or that declare none (low). The default denied list is AGPL, SSPL, BUSL-1.1 and
  Commons-Clause; replace it with `{"denied_licenses": [...]}` in `supply-policy.json` in the
  state dir. Cargo.lock records no licenses, so crates are not license-checked.
- `supply.dependencies`: every `ecosystem:name@version` not in the approved set (medium).
  `not_scanned` until `devmoter-security supply approve` records the set (audited).

- `supply.vulnerabilities`: components matched against a local OSV database (versions and
  `SEMVER`/`ECOSYSTEM` ranges; severity from the GHSA rating, `MAL-` records are critical).
  The Agent never downloads it: fetch e.g. `https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip`
  and `crates.io/all.zip` yourself, extract them, and run `supply osv import DIR` (replaces the
  database, audited; put every ecosystem's records in the one `DIR`). `not_scanned` without a database, or when an ecosystem in the inventory has no records, `stale` once it is older than 30 days.

- `supply.artifacts`: `supply artifacts record DIR` stores a SHA-256 manifest of a build output
  (audited); each scan reports files changed (high), removed or added (medium) since then.
  `forget DIR` drops a manifest, `verify` checks now.

`SOURCES.tsv` files (vendored upstream repositories) count as lockfiles: each row is an
`upstream:<name>@<commit>` dependency, so an upstream update shows in `supply diff` and is
unapproved until `supply approve`; a row not pinned to a full 40-hex commit fails the scan.

An unreadable lockfile, policy or OSV record makes the scan `failed`, never clean. `supply list` prints
the inventory, `supply sbom [--out FILE]` writes a CycloneDX 1.5 SBOM (purl, SHA-512/SHA-256
from the lockfile, license expression) and `supply diff` shows what was added or removed
since the last approval. Nothing is fetched or sent.

## DevMoter rules over permissions and the audit log

`scan` reads `permissions.json` and the audit log (read-only) and adds two results:

- `dsa_rule.permissions`: an AI principal that issued its own grant (`devmoter.agent_self_permission_change`), holds authority another agent did not delegate (`devmoter.agent_takes_other_agent_permission`), reaches another module (`devmoter.cross_module_access`), and MCP servers that can grant/revoke/delegate or issued a grant (`devmoter.mcp_permission_boundary`).
- `dsa_rule.audit`: AI principals that changed or tried to change a defense (countermeasures, permissions, policies, rules, supply-chain approvals, isolation, backups) (`devmoter.ai_defense_rule_change`), MCP servers refused at the boundary, and one approval used for several operations or more than once (`devmoter.approval_mismatch`). Repeats collapse into one finding per actor and operation.

No store or log yet → `not_scanned`; an unreadable store or an audit chain that does not verify → `failed`.

## Detection Center

HOME's Security page lists the last scan's findings with what was decided about each, the scanners that did not reach full coverage, and the scan and decision history.

- `GET /v1/detection` (human session): findings (up to 1000, highest severity first) with their `key`, `first_seen` and any disposition in force, coverage per scanner, the last 200 decisions and the last 100 scans (`<state>/scan-history.json`, new and resolved counts).
- `POST /v1/detection/mark` `{key, state, reason, days}`: records `false_positive` (up to 365 days) or `accepted_risk` (up to 90 days). Needs a second factor in this session, is refused while a countermeasure blocks mutations, and only accepts a finding of the last scan. Audited as `detection_mark`.
- `POST /v1/detection/reopen` `{key}`: removes a disposition (`detection_reopen`). Also refused while a countermeasure blocks mutations.

Dispositions live in `<state>/detection.json` (0600) and always expire. A recorded finding is still listed; A `key` covers one finding of one scan target, so the same file flagged in two repositories needs two decisions. `/v1/posture` names it in `suppressed` (`{target, fingerprint}`), and HOME leaves it out of the open count. An unreadable store suppresses nothing. A finding only counts as resolved when the scanner that reported it covered the same target in the new scan, so a failed scanner keeps its findings open. Never write a secret value in a reason.


## Credentials in AI context and BASE

`scan` adds two read-only results; findings name the file, line and kind of credential, never the value:

- `dsa_rule.ai_context` (`devmoter.secret_in_ai_context`, rule 14): agent instruction and memory
  files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `SOUL.md`, `.cursorrules`, `.cursor/rules/`,
  `.github/copilot-instructions.md` in the repository; `~/.claude`, `~/.codex`, `~/.gemini`; Hermes
  `SOUL.md` and `memories/*.md` under `$HERMES_HOME` or `~/.hermes`, every profile). Security Agent
  tokens (and the owner API token, matched by value), recovery keys and private keys are critical, provider API keys high. Placeholders such as
  `sk-xxxx…` are ignored. An unreadable file fails the scan, keeping the other findings.
- `dsa_rule.base_credentials` (`devmoter.base_admin_credential_exposure`, rule 4): BASE's
  configuration (`$DEVMOTER_BASE_CONFIG`, else `modules/base/devmoter-base.config.json`). A full
  `dmb_` API key in the configuration, its audit log, a `.env` next to it or the key store (which
  holds hashes only) is critical; a key store readable by other accounts or tracked by git is
  high. A BASE key in an AI context file is reported under the same rule.

## Module integration surface

`devmoter.module.json` declares the module-integration v1 surface. The server exposes the
canonical routes additively beside its existing API:

- `GET /v1/integration/health` and `/v1/integration/readiness` are public loopback metadata.
  Readiness verifies that required state and the audit chain are usable; a corrupt or missing
  required store is `not-ready`, never hidden.
- `GET /v1/integration/capabilities` and `/v1/integration/summary` require a currently active
  `service:home` token. Every request re-checks the countermeasure gate; other service identities
  are refused even when their token is valid. Malformed, unknown or revoked bearer tokens are
  rate-limited in memory (30 failures per minute) and there is no positive validation cache.
  Errors use the shared `{ "error": { "code",
  "message", "retryable" } }` shape. Capability truth is runtime-derived: unavailable or
  `not-integrated` capabilities have no callable endpoint projection, and the shared deferred
  audit-event/prompt-injection provenance contracts are explicitly `not-integrated`.
- The summary contains aggregate counts and coded notices only. It does not contain tokens,
  passwords, key material, raw audit events, scan payloads, filesystem paths or secret values.

The legacy `/v1/health` and owner-token `/v1/posture` routes remain unchanged for existing
callers. New HOME integration should use the canonical endpoints.

Service credentials are separate per module (`service:<module-id>`), are stored as digests, and
are shown once. `devmoter-security service rotate --id ID` atomically replaces a credential,
preserving its principal and optional sign-in scope while revoking the predecessor in the same
store revision; `revoke` is terminal. There is no positive validation cache, so rotation and
revocation are effective on the next request. `packages/security-contracts` records advisory
per-module least-privilege profiles; they document starting scope boundaries, but they are not
permission grants and do not replace owner-issued tokens, broker leases or callee-side checks.

Audit-write failure handling is operation-specific and the contracts state it explicitly:
countermeasure changes, sandbox execution, vault value disclosure and service-token lifecycle changes
refuse when they cannot be audited. Other operations (for example authentication activity and broker
use) currently warn and continue, while integration readiness reports a broken audit
chain as `not-ready`; the stricter cross-operation audit semantics remain hardening work rather
than being claimed as already implemented.

## Not done yet (later phases)
Devv-Agent wiring, BYOK AI Security Auditor.
