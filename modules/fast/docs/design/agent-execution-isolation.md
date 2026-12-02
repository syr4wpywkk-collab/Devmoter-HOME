# Agent Execution Isolation & Least-Privilege Design (#133)

## 1. Purpose & Scope
This document defines the common execution boundary, least-privilege permission model, and OS-level isolation (`bwrap`) verification for DevMoter FAST agent backends, building on `sandboxStatus` and `buildBubblewrapCommand` in `server/advanced-features.mjs` and `server/user-automation.mjs`.

## 2. Supported CLI Permission Matrix

| Backend / CLI | Isolation Mechanism | Approval Policy | Network Control | Credential / Env Handling |
| :--- | :--- | :--- | :--- | :--- |
| **Codex** | `sandbox` (`read-only` / `workspace-write`) + optional `bwrap` | `approvalPolicy` (`untrusted`, `on-request`, `normal`) | Controlled by backend sandbox & `bwrap --unshare-net` | Allowlisted env; secrets stripped in hook/sandboxed runs |
| **OpenCode** | Workspace boundary + optional `bwrap` | `permissionProfile` / `approvalPolicy` | `bwrap --unshare-net` when `allowNetwork=false` | Allowlisted env; no implicit credential forwarding |
| **Qwen / Custom CLI** | `bwrap` when `DEVMOTER_SANDBOX=required` or hook sandbox | `approvalPolicy: "untrusted"` for event triggers | `bwrap --unshare-net` when `allowNetwork=false` | Allowlisted env (`DEVMOTER_ALLOW_UNSANDBOXED_HOOKS=1` required to bypass) |

## 3. Linux ARM64 / x86_64 `bwrap` Availability & Fail-Closed Policy
- `sandboxStatus()` probes `bwrap --version` and checks `DEVMOTER_SANDBOX` (`auto` | `required` | `off`).
- When `failClosed: true` or `DEVMOTER_SANDBOX=required`, `buildBubblewrapCommand()` **must** refuse execution if `bwrap` is unavailable or `DEVMOTER_SANDBOX=off`.
- **x86_64**: Verified in CI/local environment (`/usr/bin/bwrap` available).
- **ARM64**: Design is architecture-neutral (`bwrap` binary probe via `PATH`); real ARM64 hardware verification is pending.

## 4. Independent Permission, Approval, and Audit Domains
1. **File**: Canonical project root (`realpath`), `read-only` vs `read-write` mount, `O_NOFOLLOW` for sensitive writes.
2. **Network**: Default `allowNetwork: false` (`--unshare-net` in `bwrap`) for isolated runs; explicit opt-in required.
3. **Secrets**: Subprocess env allowlist (`PATH`, `HOME`, `LANG`, etc.); secret-bearing env vars are stripped before spawning.
4. **Destructive Operations**: Mutating hooks and destructive actions require explicit approval (`approvalPolicy: "untrusted"` for event-triggered runs) and are recorded in the audit log.

## 5. Phased Rollout Plan
1. **Phase 1 (Implemented)**: Webhook/event triggers default to `approvalPolicy: "untrusted"` with `untrustedInput: true` and `eventContext`; command hooks fail closed without `bwrap`.
2. **Phase 2 (Planned)**: Apply `buildBubblewrapCommand` uniformly to all agent CLI spawns when `DEVMOTER_SANDBOX=required`, with CLI compatibility, permission denial, and token/approval revocation tests.
