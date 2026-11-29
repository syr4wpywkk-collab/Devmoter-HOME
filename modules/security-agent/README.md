# DevMoter Security Agent

Deterministic Security Core for the DevMoter ecosystem. Phase 0–1: shared
contracts, permission engine, operation authorization, common audit log,
identity/session contracts, incident and countermeasure policy, and an
independent recovery CLI. Local-first, no telemetry, no network.

| Path | What |
|---|---|
| `core/` (`dsa-core`) | Rust Security Core: `permissions`, `authz`, `audit`, `identity`, `secrets`, `recovery`, `incident`, `countermeasures`, `detection`, `isolation` |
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

## Not done yet (later phases)
Adapters for Better Auth, SimpleWebAuthn, gopass, Betterleaks, ast-grep,
CrowdSec; sandbox executors; Security UI; HOME/FAST/BASE wiring.
