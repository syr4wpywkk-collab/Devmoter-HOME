# HOME → FAST Backend Operation Screens Integration (#319, #320, #321)

Refs #319, #320, #321, #275, #310. This document defines the gap analysis, API contracts, and security boundaries for integrating OpenCode (#319), Devin (#320), and Antigravity (#321) operation screens into DevMoter HOME under the same HTTPS origin.

## 1. Current State vs. Gaps

### OpenCode (#319)
- **Existing in `modules/fast`**: `src/opencode.ts`, `src/opencode-provider-catalog.mjs`, `src/opencode-session-list.mjs`, `src/opencode-turn-state.mjs`, `src/opencode-event-compat.mjs`, and OpenCode adapter routes in `server.mjs`.
- **Existing in `apps/home`**: `server/fast-workspace.ts` projects `opencode` session summaries (`id`, `title`, `active`, `updatedAt`) into `GET /api/workspaces/fast/sessions`.
- **Gap**: `apps/home/src/features/integration/FastWorkspace.tsx` only enables interactive `ThreadHistory` for `codex`. OpenCode list/history/new/resume/send/interrupt/model-select/approval/reconnect are not yet wired through HOME's authenticated gateway, and project/session ownership (#169) enforcement for OpenCode routes in HOME is not yet implemented.

### Devin (#320)
- **Existing in `modules/fast`**: `src/devin-chat.ts` and `devin-harness/`.
- **Existing in `apps/home`**: `server/fast-workspace.ts` projects `devin` session summaries into `GET /api/workspaces/fast/sessions`.
- **Gap**: `FastWorkspace.tsx` does not enable interactive Devin operations. Launch, history, send, interrupt, and status classification (not-logged-in, CLI-absent, expired, abnormal-exit) are not yet exposed through HOME's gateway.

### Antigravity (#321)
- **Existing in `modules/fast`**: `docs/antigravity-port.md`, `server/antigravity-bridge.mjs`, and `dev/antigravity-preview/server.mjs` (offline synthetic preview only).
- **Existing in `apps/home`**: Not registered in `BACKENDS` (`["codex", "opencode", "devin"]`).
- **Gap**: Production registration, HTTP routes, persistent history, model selection, and host authorization are intentionally not implemented. Per `modules/fast/docs/antigravity-port.md` and `#121`, Antigravity remains offline-only until eligibility, licensing, host authorization, and explicit review are completed.

## 2. Security & Architecture Boundaries

- **Same HTTPS Origin**: All HOME-integrated operations must go through HOME's authenticated gateway. Never expose raw OpenCode ports, loopback direct links, or additional public ports.
- **No Credential Forwarding**: Never pass CLI login credentials, API keys, tokens, or environment variables to the browser or logs.
- **Least Privilege & #121 Freeze**: Keep `#121` new-feature freeze intact. No new providers, no auth relaxation, no automatic updates, and no unapproved external network calls.
- **Approval & Ownership**: Enforce project/session ownership (#169) and existing FAST passkey/sandbox rules.

## 3. Verification & Physical-Host Status

- Unit tests in `apps/home/test/fast-backend-policy.test.ts` verify the backend capability matrix and policy boundaries.
- **実機未検証 (Not verified on physical host)**: Live OpenCode/Devin/Antigravity CLI/daemon connectivity, real browser/Tailscale HTTPS origin behavior, passkey step-up interoperability, and systemd deployment require physical-host validation.
