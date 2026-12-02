# Security Audit Quick Action 設計・現状整理（#358）

- 対象 Issue: `#358`（`[PDF改善][Quick] セキュリティ監査`）
- 関連方針: `#121`（新機能追加の一時凍結）、`#275`、`#335`、`#341`
- 原則: Local-first / BYOK / 最小権限 / 秘密非露出 / 明示的操作 / 障害分離

## 1. 現行実装と不足の切り分け

### 既に満たされている点
- **Quick Action 導線**: `apps/home/src/features/quick-actions/actions.ts` に `security-audit`（`moduleId: "security-agent"`, `target: "security"`, `status: "planned"`）が定義されており、`QuickActions.tsx` およびコマンドパレットから `#/security`（`SecurityCenter.tsx`）へ遷移できる。
- **結果表示・状態報告**: `apps/home/src/features/security/SecurityCenter.tsx` が `apps/home/server/security-agent.ts` 経由で取得した `report.scans`（スキャナ別の `source`, `target`, `coverage`, `findingCount`, `truncated`）および `report.audit`（監査チェーン状態 `ok` / `missing` / `broken` とイベント数）を表示している。
- **無断スキャン禁止**: HOME サーバーは Security Agent の読み取り専用レポートを参照するのみで、ブラウザからの無断・自動スキャン実行は行わない。

### 不足・未実装（#121 により設計・承認待ち）
- **検査選択・明示実行 API/UI**: ブラウザから既存の検査種別を選択し、明示的に監査スキャンを起動するエンドポイントおよび UI 操作は未実装。
- `#121` の開発方針に従い、未実装の実行機能について成功表示を偽装せず、`status: "planned"` の案内導線として扱う。

## 2. 設計方針（承認後の実装要件）

1. **同一 HTTPS 入口・認可**: HOME のセッション認証および CSRF/Origin 検証を通過したオーナーのみが実行を要求できること。
2. **明示実行・無断スキャン禁止**: ユーザーが検査対象・種別を明示選択し、実行ボタンを押下した場合のみ Security Agent へ委譲する。
3. **秘密非露出**: 検査結果・エラー応答にトークン・鍵・生の内部スタックを含めない。
4. **障害分離**: Security Agent 停止時・未設定時は「停止 / 未設定」を正直に表示し、HOME 本体の他機能を巻き込まない。

## 3. 検証・テスト観点

| 観点 | 期待挙動 | 状態 |
| --- | --- | --- |
| 正常（案内導線） | Quick Action から `#/security` へ遷移し、既存の `scans` / `audit` が表示される | 既存単体テストでカバー |
| 異常（Agent 応答不正） | 不正ペイロードは拒否され、偽の `ok` 表示を行わない | `security-agent.test.ts` |
| 認可拒否 | 未認証時は API が閉鎖される（auth required 時） | `api.test.ts` |
| 停止・未設定 | Security Agent 停止/未設定時は未接続・未設定として表示 | `SecurityCenter.tsx` |
| 取消・明示実行 | 明示実行 API 自体は `#121` により未実装（設計・承認待ち） | 実機未検証 |
