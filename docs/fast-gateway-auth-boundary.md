# FAST 共通ゲートウェイ・認証境界仕様 (#318)

## 1. 目的と前提
- 親Issue #275、PR #310、`modules/fast/docs/home-basic-screen.md` を前提とし、HOME (`apps/home/server`) の単一 HTTPS 入口 (`/apps/fast/` および `/api/home/v1/workspaces/fast-ui/*`) における FAST ゲートウェイ・認証境界の契約を定義する。
- 原則: Local-first / Self-hosted / BYOK、最小権限、秘密非露出、loopback 直リンクや追加公開ポートの不使用。
- 試験フラグ `DEVMOTER_HOME_FAST_UI_EXPERIMENTAL` は既定 OFF (`"1"` 以外は 404)。

## 2. 現行コードの実装状況と棚卸し
### 2.1 静的アセット配信 (`apps/home/server/fast-ui-static.ts`)
- マウントパス: `/apps/fast/`
- 許可アセット: `index.html`, `login.html`, `login.js`, `icon-192.png`, `apple-touch-icon.png`, `assets/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(js|css|svg|png|woff2|woff|ttf)`
- 境界検証:
  - `applySecurityHeaders(res, { csp: true })`
  - `rejectForeignHost` および `configuredOrigin(env.DEVMOTER_HOME_FAST_UI_ORIGIN)` による Host 一致検証
  - `build.json` (`mount === "/apps/fast/" && experimental === true`) と `realpath` によるディレクトリトラバーサル防止

### 2.2 ゲートウェイ API (`apps/home/server/fast-ui-gateway.ts`)
- ベースパス: `/api/home/v1/workspaces/fast-ui`
- **許可された REST/SSE エンドポイント**:
  - `GET`: `auth/status`, `auth/passkey/status`, `health`, `codex/health`, `devin/health`, `projects`, `office/documents`, `codex/events` (SSE), `dev/session-context?projectId=<ID>`
  - `POST`: `auth/agent/login`, `auth/passkey/login/options`, `auth/passkey/login/verify`, `auth/logout`, `auth/passkey/logout`, `codex/rpc`, `codex/approval`, `safety/guard`
- **許可された Codex RPC (`basicCodexRequest`)**:
  - 読み取り系: `thread/list`, `thread/read`, `model/list`, `account/rateLimits/read`
  - 変更系 (`x-pocket-operation-id` 必須): `thread/start`, `thread/resume`, `turn/start` (`clientUserMessageId === x-pocket-operation-id`), `turn/interrupt`
- **拒否対象 (非許可)**:
  - 任意パス・クエリ・URL エンコードされたトラバーサル、WebSocket/任意 RPC 転送、`terminal/*`、`opencode/*`、`auth/local/login`、`auth/passkey/register/options`、`auth/github/start` 等。

## 3. 認証・セッション・CSRF・Cookie 分離境界
1. **HOME 認証必須**: `auth.mode === "required"` かつ `auth.check(req)` が `active`・`current`・`thisDevice`・`!suspicious` であり、`devmoter_home_device` Cookie が存在すること。
2. **Origin / Host / CSRF**: `req.headers.host === origin.host`、`sec-fetch-site` が `same-origin` / `none` / 未指定、`POST` 時は `req.headers.origin === origin.origin` かつ `Content-Type: application/json`。
3. **Cookie 分離**: FAST の `devmoter_session` / `devmoter_passkey` は `__Secure-dm_home_fast_` プレフィックス付きで `Path=/api/home/v1/workspaces/fast-ui/; Secure; HttpOnly; SameSite=Strict` に閉じ込め、`[session.id, session.user, device]` で HMAC-SHA256 署名バインドする。HOME の認証 Cookie や Bearer トークンは上流へ転送しない。
4. **権限・所有権・安全ガード**: `turn/start` のテキストはサーバー側で `/api/safety/guard` を再検証し、`decision === "allow"` 以外は 403 で拒否する。
5. **実機未検証事項**: 実環境での Cookie ローテーション、Passkey/所有者バインディング、iPhone Safari での同一 Origin 挙動は **実機未検証**。
