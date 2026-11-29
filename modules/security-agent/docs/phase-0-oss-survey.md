# Phase 0: OSS survey and provenance

Sources are pinned in `upstream/SOURCES.tsv`. Nothing below is linked into the
Security Core yet; each is reached through an adapter in a later phase, and
the core keeps working when the adapter is missing.

| OSS | License | Role | Local-first notes |
|---|---|---|---|
| CASL 7.1.3 | MIT | UI/route permission hints (`packages/security-contracts/casl`) | Advisory only; the Rust core decides. |
| SimpleWebAuthn 14.1.0 | MIT | Passkey/WebAuthn verification (DSA-04) | No network calls; RP ID must be the local host. |
| Better Auth 1.7.29 | MIT | Password/session/MFA flows for HOME (DSA-04) | Telemetry must be off: set `BETTER_AUTH_TELEMETRY=0` and never set `BETTER_AUTH_TELEMETRY_ENDPOINT`. |
| gopass 1.17.5 | MIT | Vault backend (DSA-03) | Use the `age` crypto backend; no remote git sync by default. |
| Betterleaks | MIT | Secret scanning (DSA-05) | Run with credential validation disabled; findings carry fingerprints only. |
| ast-grep 0.51.3 | MIT | DevMoter-specific code rules (DSA-05) | Pure local. |
| CrowdSec | MIT | Runtime log/behaviour detection (DSA-05) | Disable `online_client`, `share_custom`, `share_tainted`; no CAPI enrolment by default. |
| rustic 0.12.0 | MIT/Apache-2.0 | Encrypted, verified backups (DSA-02) | Build without `opentelemetry`, `prometheus`, `self-update` default features. |

Existing FAST code (`server/auth.mjs`, `auth-guard.mjs`, `passkey-auth.mjs`,
`secret-store.mjs`, `secret-redaction.mjs`, `verification-sandbox.mjs`,
`auth-audit.mjs`) stays in place. Phase 2 wraps it behind the same contracts
instead of replacing it, so FAST login keeps working during migration.

## New third-party code in this change

| Item | License | Use |
|---|---|---|
| `argon2`, `sha2`, `hmac`, `subtle`, `getrandom` (RustCrypto) | MIT/Apache-2.0 | Password/recovery-key hashing, audit chain, constant-time compare, OS CSPRNG |
| `serde`, `serde_json` | MIT/Apache-2.0 | Contract serialisation |
| `rpassword` | Apache-2.0 | Hidden recovery-key prompt |
| `proptest` (dev) | MIT/Apache-2.0 | Property tests |
| EFF large wordlist (`recovery-cli/assets/eff_large_wordlist.txt`) | CC BY 3.0 US, © Electronic Frontier Foundation | Offline passphrase generation |

No custom cryptographic algorithm is implemented.
