# HOME → FAST 添付ファイル・既存ファイル操作統合設計 (#324)

Refs #275, #324, PR #310, `modules/fast/docs/home-basic-screen.md`.

## 1. 背景と担当範囲

- 現行の HOME 統合（`apps/home/server/fast-ui-gateway.ts`）は試験的 Codex 基本画面のみを接続しており、添付ファイル・既存ファイル操作は未接続（拒否）となっている。
- 本ドキュメントは、既存 FAST のアップロード・添付・プレビュー・ダウンロードの対応範囲を棚卸しし、同一 HTTPS 入口へ統合するための契約を定義する。
- `#121` の新機能凍結を維持し、新規プロバイダーや認証緩和は対象外とする。

## 2. 現行コードの棚卸し

### FAST 側（`modules/fast/server.mjs`, `modules/fast/server/advanced-api.mjs`, `modules/fast/server/attachments.mjs`）
- 添付ファイル:
  - `POST /api/llm/attachments` (`claimOperation`)
  - `DELETE /api/llm/attachments/:id` (`claimOperation`)
  - `/api/attachments/*`
- プロジェクトファイル・プレビュー・ダウンロード:
  - `GET /api/projects/:id/files`
  - `GET /api/projects/:id/preview`
  - `GET/POST /api/projects/:id/artifacts`
  - `GET /api/artifacts/:id/preview`
  - `GET /api/artifacts/:id/download`
  - `GET /api/live-preview/proxy/*`（サンドボックス CSP 付き、読み取り専用）

### HOME 側（`apps/home/server/fast-ui-gateway.ts`）
- 現行の `fastUiRoute` は上記エンドポイントをすべて拒否している。

## 3. 統合方針とセキュリティ契約

1. **既存制約の維持**:
   - サイズ上限・許可ファイル種別・パス（トラバーサル防止）・所有者・保存期限の既存制約を維持する。
   - 最小ポリシー検証の土台を `apps/home/server/fast-p1-policies.ts`（`matchFastFilesRoute`）に定義した。
2. **非信頼コンテンツの隔離**:
   - 非信頼 HTML/SVG 等を同一オリジンで直接実行しない（`Content-Disposition: attachment` または既存のサンドボックス CSP 分離を維持）。
3. **モバイル操作・失敗時復旧**:
   - iPhone でのファイル選択・取消、重複送信防止、アップロード失敗時の一時ファイル掃除を統合時の必須検証項目とする。

## 4. 検証計画・実機未検証事項

- 単体テスト: `apps/home/test/fast-p1-policies.test.ts` にて許可ルート・ID 形式・パストラバーサル拒否を確認。
- **実機未検証**: iPhone Safari でのファイル選択・取消、大容量ファイル送信中断時の一時ファイル掃除は実機未検証。
