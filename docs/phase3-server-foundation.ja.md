# Phase 3 サーバー基盤設計（#180 / #181 / #182）

## 概要

Phase 3 サーバー基盤トラックでは、DevMoter HOME / FAST のサーバー保守性・安全性・一貫性を高めるため、以下の3つの課題に対応する。

1. **#180 サーバールートの責務分割**: HTTP ルートハンドラからトランスポート管理（SSE セッション）やドメインイベント整形を切り離し、疎結合なモジュール構成とする。
2. **#181 設定スキーマとバリデーション統一**: 環境変数・設定値のパースと検証を型安全なスキーマとして統一し、起動時に fail-closed で不正設定を検出する。
3. **#182 ストリーミング処理の共通化**: SSE（Server-Sent Events）のヘッダ設定・イベントフレーム生成・ハートビート・接続クリーンアップを共通モジュール化する。

## 原則

- **ローカルファースト / セルフホスト / BYOK**: 外部クラウドへの暗黙通信や外部依存を前提としない。
- **秘密情報の非露出**: トークン・APIキー等の秘密情報をログ・フロントエンド応答・Git に残さない。
- **Fail-Closed**: 設定不正や認証失効時は安全側（起動拒否・ストリーム即時終了）に倒す。
- **既存ファイル非破壊**: 本基盤は新規モジュールとして追加し、既存サーバーへの組み込みは後続フェーズで段階的に行う。

## モジュール構成

### 1. `modules/fast/server/sse-session.mjs`（#182）

SSE 接続のライフサイクルを管理する共有モジュール。

- `formatSseEvent({ event, data, id, retry })`: SSE プロトコル準拠のフレーム文字列を生成する。
- `createSseSession(req, res, options)`:
  - `200 OK` + `text/event-stream; charset=utf-8`, `cache-control: no-store`, `connection: keep-alive` を送信。
  - `send(event, data, meta)` / `comment(text)` による安全な送信（close 後は no-op）。
  - 定期ハートビート（デフォルト 15000ms、`: heartbeat\n\n`）と `close` / `error` 時の確実なクリーンアップ。
  - `onClose(callback)` によるリソース解放フック登録。

### 2. `modules/fast/server/agent-run-events.mjs`（#180 / #182）

Agent Run の状態変化イベントを購読・整形・配信する共有モジュール。

- `AGENT_RUN_EVENT_TYPES`: `state`, `run.updated`, `run.completed`, `run.failed`, `approval.requested` 等の標準イベント名定義。
- `createAgentRunEventStream({ session, service, verifyAccess })`:
  - 初回接続時に `service.list()` のスナップショットを `state` イベントとして送信。
  - `service.subscribe(...)` が存在する場合に購読し、アクセス検証（`verifyAccess`）を通過した場合のみイベントを転送。
  - 検証失敗時や例外時は即座に `session.close()` を呼び出して fail-closed とする。

### 3. `apps/home/server/config-schema.ts`（#181）

HOME サーバーの設定スキーマと統一バリデーションを提供するモジュール。
（既存の `apps/home/server/config.ts` を上書きせず、拡張スキーマとして新規追加）

- `readHomeRuntimeConfig(env)`:
  - `readServerConfig(env)` および `readAllowedHosts(env)` を統合。
  - `DEVMOTER_HOME_AUTH`（`off` | `required`、デフォルト `off`）の正規化。
  - `DEVMOTER_HOME_REQUEST_TIMEOUT_MS` / `DEVMOTER_HOME_MAX_BODY_BYTES` 等の数値設定に対する範囲検証（不正値は `ConfigError`）。
  - 秘密情報（トークン等）をエラーメッセージや返却オブジェクトのログ出力に含めない設計。
