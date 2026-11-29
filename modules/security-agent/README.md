# DevMoter Security Agent

Deterministic Security Core for the DevMoter ecosystem. Phase 0–1: shared
contracts, permission engine, operation authorization, common audit log,
identity/session contracts, incident and countermeasure policy, and an
independent recovery CLI. Local-first, no telemetry, no network.

| Path | What |
|---|---|
| `core/` (`dsa-core`) | Rust Security Core: `permissions`, `authz`, `audit`, `identity`, `secrets`, `recovery`, `incident`, `countermeasures`, `detection`, `isolation` |
| `agent/` (`devmoter-security`) | Runtime: `scan` (Betterleaks, ast-grep, CrowdSec adapters + DevMoter git/listener rules), `serve` (read-only loopback posture API for HOME, default `127.0.0.1:8795`), `status` |
| `recovery-cli/` (`devmoter-recovery`) | Offline recovery: `guide`, `doctor`, `password`, `passphrase`, `key init/test/add/rotate/revoke`, `audit verify`, `backup`, `restore` |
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
when it is missing, `doctor` says so and nothing is reported as backed up.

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
lives in `~/.devmoter/security` (`DEVMOTER_SECURITY_DIR`).

## Not done yet (later phases)
HOME login (Better Auth / SimpleWebAuthn), gopass vault and Secret Broker
wiring, countermeasure executors and sandbox, FAST/BASE/Devv-Agent wiring,
BYOK AI Security Auditor.
