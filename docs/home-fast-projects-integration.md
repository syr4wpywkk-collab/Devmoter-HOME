# HOME → FAST プロジェクト管理・編集統合設計 (#325)

Refs #275, #325, PR #310, `modules/fast/docs/home-basic-screen.md`.

## 1. 背景と担当範囲

- 現行の HOME 統合（`apps/home/server/fast-ui-gateway.ts`）は試験的 Codex 基本画面のみを接続しており、プロジェクトの読み取り（`GET /api/projects`, `GET /api/dev/session-context?projectId=...`）のみを許可している。
- 本ドキュメントは、既存 FAST プロジェクト画面と CRUD を同一 HTTPS 入口へ統合するための契約を定義する。#249 の HOME 一覧とは役割を分担する。

## 2. 現行コードの棚卸し

### FAST 側（`modules/fast/server.mjs`）
- `GET /api/projects`: 登録済みプロジェクト一覧取得
- `POST /api/projects`: プロジェクト作成・追加（`claimOperation`）
- `GET /api/projects/:id/git/(status|files|diff)`: Git 状態・ファイル・差分参照
- `GET/POST/DELETE /api/projects/:id/index(/rebuild|/status|/search)?`: プロジェクトインデックス操作

### HOME 側（`apps/home/server/fast-ui-gateway.ts`）
- 現行は `GET /api/projects` と `GET /api/dev/session-context?projectId=...` のみ許可し、作成・編集・削除は拒否している。

## 3. 統合方針とセキュリティ契約

1. **登録済み ID 限定と明示的確認**:
   - 登録済み ID による選択・既存作成/編集/削除を対象とし、任意パス操作・他主体へのアクセス・暗黙の削除を禁止する。
   - 最小ポリシー検証の土台を `apps/home/server/fast-p1-policies.ts`（`matchFastProjectsRoute`）に定義した。
2. **#249 との分担**:
   - HOME 一覧（#249）はモジュール横断の参照・導線を担当し、FAST プロジェクト CRUD は FAST モジュール境界内で既存の所有者・承認・`claimOperation` 契約を維持する。

## 4. 検証計画・実機未検証事項

- 単体テスト: `apps/home/test/fast-p1-policies.test.ts` にてプロジェクト CRUD・Git/Index サブルート・不正 ID 拒否を確認。
- **実機未検証**: 実環境でのプロジェクト作成・削除時の確認フローおよび失敗復旧は実機未検証。
