# 既存 Vault / Broker との互換・移行設計 (#376)

## 1. 目的と位置づけ

- 親Epic: `#366`（オーナー承認済みのVault限定新機能例外。安全性を性能より優先）
- 対象Issue: `#376`（`#234`, `#199`, `#67` と連携）
- 原則: 既存サービスを壊さず、無断移行・自動権限付与・本番秘密の使用を禁止する。

## 2. 既存 Security Agent Vault / Broker の調査結果

`modules/security-agent/docs/invariants.md` および `threat-model.md`、`packages/security-contracts/contracts.json` より、現行の役割分担は以下の通り:

- **Vault / Adapter (`gopass` 等)**: 秘密値の保管を担う。秘密値はアダプタ外へ出さない。
- **Broker (`secrets::BrokerLease::authorize_use`)**: 宛先（destination）・操作（operation）・有効期限（time）・予算（budget）を制限したリースを発行・検証する（Invariant #4: `vault_secret_not_to_unauthorized`）。
- **AI境界 (`secrets::guard_ai_context`)**: AI コンテキストへの秘密値提供を禁止する。

## 3. 互換・移行方針（明示承認・バックアップ・ロールバック付き）

1. **既存サービスの非破壊**:
   - 既存の `BrokerLease` 契約および `security-agent` の認可ゲート（`authz::Gate`）をそのまま維持し、後方互換性のない破壊的変更を行わない。
2. **明示承認（Explicit Approval）必須**:
   - 移行計画はオーナーの明示承認（`explicitApproval: true`）がない限り実行を拒否する。自動移行・サイレント移行・自動権限付与は禁止。
3. **事前バックアップ必須**:
   - 移行開始前に、暗号化済みバックアップ（`#375` 準拠、`backupVerified: true`）の取得と整合性確認を必須とする。
4. **ロールバック手順の事前定義**:
   - 移行失敗・検証失敗時に元の Vault/Broker 状態へ戻せるロールバック計画（`rollbackPlanId`）を必須とし、失敗時は原本を保護する。
5. **本番秘密の使用禁止**:
   - 開発・テスト・移行検証では合成データのみを使用し、本番秘密を使用しない。

## 4. 未検証範囲と保証限界

- **実機未検証**: 稼働中の既存 Security Agent デーモンに対するエンドツーエンドの移行試験は未実施。
- 現時点では設計ドキュメントおよび移行計画バリデーションの土台実装のみであり、実データ移行コマンドは含まない。
