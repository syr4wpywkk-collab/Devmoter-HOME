# Issue #289 受入検証記録

関連 Issue: #289 (関連: #121, #237, #238, #239, #244)

## 1. ローカル検証結果（自動テスト・型検査・ビルド）

- `npm run check` (`tsc --noEmit` + `node --test` + `vite build`) にて以下を確認:
  - `apps/home/test/integration-ui.test.ts`:
    - `integrationCoverage` が `kind === "service"` のモジュール（5件: `fast`, `devagent`, `base`, `security-agent`, `wrapper`）のみを分母とし、`office`・`math-engine`（`kind === "library"`）をサービス分母に含めないこと。
    - `wrapper` の未設定（`not_configured`）・停止（`offline`）・接続成功（`online`）が区別され、未設定時は 4/5 として集計されること。
    - 依存関係行が `satisfied` / `stopped` / `incompatible` / `unreported` を区別すること。
  - 権限・認証・安全側の拒否を弱める変更は行っていない。

## 2. 実機環境・iPhone Safari 受入確認

- iPhone Safari からの接続確認、実機 systemd プロセス稼働、Security Agent 実機縮退理由の診断、および `DEVMOTER_HOME_WRAPPER_URL` 設定修正後の定期更新反映は **実機未検証**。
- 個別サービスの設定修正は既存 Issue（#237 FAST, #238 Agent, #244 Wrapper, #239 BASE）に紐付け、本作業では重複実装しない。
