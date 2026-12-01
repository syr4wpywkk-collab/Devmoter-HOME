# FAST 設定・プロバイダー管理統合設計 (#326)

Refs: #326, #275, #292, #121

## 1. 目的と前提原則

本ドキュメントは、既存 FAST の設定・プロバイダー管理・接続状態・初期登録手順を DevMoter HOME の同一 HTTPS 入口（`/apps/fast/`）へ統合するための棚卸しと設計・API 契約を定義する。

- **Local-first / Self-hosted / BYOK**: すべての設定・認証状態はホストローカルに保持し、外部通信や自動更新を暗黙に行わない。
- **秘密非露出**: API キー・トークン・リカバリーキー等の秘密情報は、マスクされたメタデータ（設定有無・プロバイダー名・末尾ヒント等）のみを返し、ブラウザ保存（`localStorage` / `sessionStorage`）・フロントエンド状態・ログ・Git に残さない。
- **最小権限・明示的認可**: 設定変更・プロバイダー登録・再認証は HOME オーナーセッションおよび Security Agent の単回利用チケット・既存 FAST パスキー要件を迂回しない。
- **Loopback 直リンク禁止**: ブラウザへ loopback URL や追加公開ポートを露出しない。

## 2. 既存 FAST 設定・プロバイダー関連機能の棚卸し

現行 `modules/fast/` における関連実装と API エンドポイントは以下の通り。

| 領域 | 既存実装ファイル | 主な API / 機能 | 現状の HOME 統合状況 |
| :--- | :--- | :--- | :--- |
| 設定パネル全般 | `modules/fast/src/settings.ts` (`mountSettingsPanel`) | `/api/auth/status`, `/api/auth/account`, `/api/auth/logout`, `/api/devices`, `/api/pairings` | 未統合（#275 では意図的に対象外） |
| 秘密・プロバイダー管理 | `modules/fast/src/settings.ts` | `/api/secrets/status`, `/api/secrets`, `/api/secrets/lock`, `/api/secrets/:action` | 未統合（秘密はマスク表示のみ許可） |
| 外部プロバイダー連携 | `modules/fast/src/settings.ts` | `/api/auth/:provider/start`, `/api/auth/providers/:provider/disconnect`, `/api/auth/github/poll` | 未統合（暗黙の外部通信禁止を維持） |
| モデル・プロバイダーカタログ | `modules/fast/src/api-provider-catalog.mjs`, `opencode-provider-catalog.mjs`, `qwen-model-store.mjs` | モデル一覧・選択状態 | 未統合 |
| 接続状態・診断 | `modules/fast/src/settings.ts` | `/api/system/diagnostics`, `/api/cli`, `/api/projects` | `/api/projects` のみ一部参照 |
| 初期登録ウィザード | `modules/fast/src/setup-wizard.ts` (`mountSetupWizard`) | `/api/setup/status`, `/api/setup/plan`, `/api/setup/execute` | 未統合 |

## 3. HOME 統合における API 契約とポリシー

### 3.1 状態モデル

- **未設定状態 (`unconfigured`)**: プロバイダーまたは秘密が未登録の場合、エラーではなく明示的な未設定メタデータとして返却する。
- **読取 (`read`)**: 設定値・プロバイダー接続状態・モデル選択を返却。秘密フィールドは `configured: boolean` と `maskedHint`（例: `sk-****1234`）のみを許可し、生値（`apiKey`, `token`, `secret`, `password`, `privateKey` 等）はゲートウェイ層で除去・拒否する。
- **変更 (`update`)**: 明示的なユーザー操作と有効な HOME セッション・CSRF/Origin 検証を必須とし、変更前後の差分検証を行う。
- **取消 (`cancel` / `revert`)**: 未保存のフォーム変更はローカルで破棄可能とし、確定前の状態へ安全に戻せること。
- **再認証 (`reauth`)**: セッション失効（401）やパスキー昇格要求時は、再認証フローへ誘導し、暗黙の再試行や権限緩和を行わない。

### 3.2 非対象（#121 新機能凍結）

- 新規プロバイダーの追加、IPA/APK 対応、認証緩和、無断外部通信、自動更新は対象外とする。

## 4. 検証計画

- **単体テスト**: 秘密マスキング・生値拒否、未設定状態、読取/変更/取消、認可拒否（401/403）、サービス停止（502/503）を検証する（`apps/home/test/fast-settings-policy.test.ts`）。
- **実機未検証項目**: 実ブラウザ（iPhone Safari 含む）での設定画面操作、実 Security Agent / FAST とのパスキー再認証連携、Tailscale 経由の HTTPS 動作確認は **実機未検証**。
