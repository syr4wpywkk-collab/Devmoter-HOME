# HOME → FAST ターミナル操作統合設計 (#323)

Refs #275, #323, PR #310, `modules/fast/docs/home-basic-screen.md`.

## 1. 背景と担当範囲

- 現行の HOME 統合（`apps/home/server/fast-ui-gateway.ts`）は試験的 Codex 基本画面のみを接続しており、ターミナル操作は未接続（拒否）となっている。
- 本ドキュメントは、既存 FAST ターミナルの UI・通信・権限契約を同一 HTTPS 入口（`FAST_UI_API`）へ統合するための設計と境界を定義する。
- `#121` の新機能凍結を維持し、任意ホスト転送・権限追加・追加公開ポート・loopback 直リンクは行わない。

## 2. 現行コードの棚卸し

### FAST 側（`modules/fast/server.mjs`, `modules/fast/server/terminal.mjs`, `modules/fast/server/terminal-websocket.mjs`）
- HTTP エンドポイント:
  - `GET /api/terminal/sessions` (`listSessions`)
  - `POST /api/terminal/sessions` (`create`, `claimOperation`)
  - `POST /api/terminal/sessions/:uuid/claim` (`claimSession`, `claimOperation`)
  - `GET /api/terminal/sessions/:id` (`info`)
  - `GET /api/terminal/sessions/:id/stream?after=<seq>` (`stream`)
  - `POST /api/terminal/sessions/:id/input` (`input`, `claimOperation` + `operationId`)
  - `POST /api/terminal/sessions/:id/socket-ticket` (`issueSocketTicket`, `claimOperation` + `operationId`)
  - `DELETE /api/terminal/sessions/:id` (`close`, `claimOperation`)
- WebSocket エンドポイント:
  - `GET /api/terminal/sessions/:uuid/socket?after=<seq>`
  - サブプロトコル: `devmoter-terminal.v1` および `devmoter-ticket.<64-hex>`
  - Origin 検証（`expectedRequestOrigin`）、`maxPayload: 40 * 1024`、`perMessageDeflate: false`
  - `authorizeSocket` によりセッション・チケット・Origin・デバイス所有者を検証

### HOME 側（`apps/home/server/fast-ui-gateway.ts`）
- 現行の `fastUiRoute` は `READS`, `BASIC_RPC`, `AUTH_WRITES`, `dev/session-context` のみを許可し、`/api/terminal/*` はすべて拒否する。

## 3. 統合方針とセキュリティ契約

1. **同一 HTTPS 入口と最小経路**:
   - `FAST_UI_API` 配下の明示的なターミナルルートのみを許可し、任意のクエリ・パス転送を禁止する。
   - 最小ポリシー検証の土台を `apps/home/server/fast-p1-policies.ts`（`matchFastTerminalRoute`）に定義した。
2. **所有者・プロジェクト・デバイス境界**:
   - 登録済みプロジェクトと所有者・デバイスバインディングに限定し、切断・失効・別主体を拒否する。
   - 既存のサンドボックス・承認・`claimOperation` / `operationId` による重複防止を維持する。
3. **WebSocket 再接続と Origin 検証**:
   - 開始・入出力・リサイズ・終了・再接続（`after=<seq>`）において、同一公開オリジン検証と短寿命ソケットチケットを必須とする。

## 4. 検証計画・実機未検証事項

- 単体テスト: `apps/home/test/fast-p1-policies.test.ts` にてルート・ID・メソッド検証および不正入力拒否を確認。
- **実機未検証**: 実機（Linux ホスト上の `tmux` / `node-pty`、iPhone Safari でのリサイズ・再接続・バックグラウンド復帰）は未検証。
