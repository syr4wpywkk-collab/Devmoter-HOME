# Backup & Recovery Quick Action 設計・現状整理（#359）

- 対象 Issue: `#359`（`[PDF改善][Quick] バックアップ・復旧`）
- 関連 Issue / 方針: `#121`、`#236`、`#350`、`#275`、`#335`、`#341`
- 原則: Local-first / BYOK / 最小権限 / 秘密非露出 / 明示的操作 / 障害分離

## 1. 現行実装と不足の切り分け

### 既に満たされている点
- **Quick Action 導線**: `apps/home/src/features/quick-actions/actions.ts` に `backup-recovery`（`moduleId: "security-agent"`, `target: "security"`, `status: "planned"`）が定義されており、`#/security`（`SecurityCenter.tsx`）へ遷移できる。
- **ローカルバックアップ・復旧状態の可視化**: `SecurityCenter.tsx` の `RecoveryRows` が以下を表示している。
  - 復旧鍵の数・ローテーション/テスト要否（`keysActive`, `rotationDue`, `testDue`）
  - バックアップエンジン有無（`backupEngine`）、保護対象（`backupProtection`）、スケジュール（`schedule`）、最終バックアップ/復旧テスト結果（`lastBackup`, `lastRestoreTest`）
  - 認証復旧ページ（`/recovery.html`）への導線および CLI コマンド案内（`devmoter recovery key init`, `devmoter recovery backup schedule ...`, `devmoter-recovery restore test ...`）

### 不足・未実装（#121 により設計・承認待ち）
- **HTTPS 経由のバックアップ設定変更・破壊的復旧**: ブラウザからバックアップ設定を変更したり、破壊的復旧を実行する API/UI は未実装。
- `#121` に従い、未実装の操作について成功表示を偽装しない。

## 2. 設計方針（承認後の実装要件）

1. **破壊的復旧の再認証と確認**: データを上書き・巻き戻しする破壊的復旧操作は、直前の再認証（passkey / TOTP / recovery code 等）と明示的な確認ステップを必須とする。
2. **Local-first**: バックアップ先・鍵管理はローカル環境を基本とし、暗黙の外部送信を行わない。
3. **秘密非露出**: 復旧鍵やパスフレーズをフロントエンド状態・ログ・Git に残さない。

## 3. 検証・テスト観点

| 観点 | 期待挙動 | 状態 |
| --- | --- | --- |
| 正常（導線・状態表示） | Quick Action から `#/security` へ遷移し、`RecoveryRows` と `/recovery.html` 導線が表示される | 既存単体テストでカバー |
| 異常（不正な復旧レポート） | `security-agent.ts` が不正値を拒否する | `security-agent.test.ts` |
| 認可拒否 | 未認証時は API が閉鎖される | `api.test.ts` |
| 停止・未設定 | `backupEngine: false` や `backupProtection: null` 時に未設定として表示 | `SecurityCenter.tsx` |
| 破壊的復旧・取消 | ブラウザからの破壊的復旧は `#121` により未実装（設計・承認待ち） | 実機未検証 |
