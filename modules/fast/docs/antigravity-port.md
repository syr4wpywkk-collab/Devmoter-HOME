# Antigravity ACP migration: offline foundation

Source: DevMoter commit 96d2dfb4d0145ac1474c2c64d23416f3b6da25ed, server/antigravity-bridge.mjs, src/antigravity.ts, test/antigravity.test.mjs (MIT, Copyright (c) 2026 DevMoter contributors).

This is a rewritten lifecycle foundation, not a copy of the legacy stream-json bridge. It retains session start/send/interrupt/close, bounded streamed text and public snapshots. The existing FAST AcpAdapter owns protocol handling. A test injects an in-memory stdio fixture, without installing or launching any third-party agent.

Official protocol reference: https://antigravity.google/docs/cli/acp/

## Scope boundary

- No production registration, HTTP routes, automatic start, login, provider credentials, account switching, scraping, raw model proxy or bypass.
- Permissions are cancelled by default. Existing ACP client filesystem/terminal capabilities remain unavailable. The bridge does not claim to sandbox a third-party agent's own tools.
- The absolute path check is not a project authorization boundary; a future authenticated host caller must use the existing project resolver.
- No production activation or real-service tests until eligibility, licensing, host authorization, upstream compatibility and explicit review have been verified.
- Future UI integration must use safe text rendering, per-user/project session authorization, rate limits, reconnect handling and explicit permission policy. Model selection, persistent history and production lifecycle integration are not implemented in this patch.
- Existing #121 freeze: owner requested migration; keep this patch isolated and do not merge without review.

Test from modules/fast: node --test test/antigravity-bridge.test.mjs

## Offline UI preview

The isolated developer preview is under dev/antigravity-preview. It binds only to a random loopback port, checks Host and Origin, uses a hardcoded synthetic transport through the bridge, and exposes no production routes. The model selector contains synthetic models only. Browser-entered text stays in browser storage; only the fixture model identifier and a fixed synthetic prompt pass to the bridge. Use fake data only. History is browser-local, bounded, validated, and deletable; it is not the production BASE database or upstream history.

From modules/fast: node dev/antigravity-preview/server.mjs
Tests: node --test test/antigravity-preview.test.mjs test/antigravity-bridge.test.mjs

No CLI install, login, or live integration is included.
