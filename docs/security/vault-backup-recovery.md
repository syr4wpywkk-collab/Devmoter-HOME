# Vault ローカル暗号化バックアップ・復旧設計 (#375)

## 1. 目的と位置づけ

- 親Epic: `#366`（オーナー承認済みのVault限定新機能例外。安全性を性能より優先）
- 対象Issue: `#375`（`#350` 等の汎用バックアップ設計と分担し、Vault固有の暗号化・復旧鍵分離・原本保護を扱う）
- 原則: ローカルファースト / セルフホスト / BYOK。外部通信既定禁止、最小権限、秘密非露出、AIへの秘密値提供禁止。

## 2. 現行コードとの境界

- `modules/security-agent/core/`: Rust製 Security Core。`recovery::RecoveryKeyStore` と `devmoter-recovery` CLI がローカル状態ディレクトリと復旧鍵（Argon2idハッシュ）を扱う（`modules/security-agent/docs/invariants.md` の Invariant #9: `recovery_independent_of_normal_auth`）。
- `packages/security-contracts/`: JS/TS 側の共有契約・ポリシー検証。
- `apps/home/server/`: HOME サーバー。Vault の生秘密値をフロントエンドや AI コンテキストに渡さない。

## 3. 脅威モデルと暗号/認証契約

1. **暗号化のまま明示指定のローカル保存**:
   - バックアップは平文展開せず、暗号化済みアーカイブ（AEAD + 整合性タグ/SHA-256 ダイジェスト）として、オーナーが明示指定したローカルパスにのみ保存する。
   - クラウドや外部ネットワークへの自動送信は禁止。
2. **Vault自身の復旧鍵をVaultだけに置かない**:
   - 復旧鍵（Recovery Key）は Vault 本体の暗号化ストア内部のみに保存してはならない（自己参照によるロックアウト防止）。
   - 復旧鍵はオフライン保管または独立したローカル復旧ストア（`recovery_independent_of_normal_auth`）に分離する。
3. **整合性検証・復元試験・版互換**:
   - マニフェストに `formatVersion`、`vaultSchemaVersion`、`checksumSha256`、`encrypted: true`、`recoveryKeySeparated: true` を必須とする。
   - 復元前にチェックサムとバージョン互換性を検証し、検証失敗時は即座に拒否（fail-closed）する。
4. **失敗時原本保護**:
   - 復元は一時ステージング領域で検証完了後にのみアトミックに置換する。検証・復号に失敗した場合、既存の原本 Vault データを上書き・削除しない。

## 4. 未検証範囲と保証限界

- **実機未検証**: ARM64 / x86_64 実機および iPhone / Chromebook でのバックアップ・復元試験は未実施。
- **外部専門監査未実施**: 独立した第三者による暗号実装監査は未実施。
- 本設計および `packages/security-contracts` のポリシー検証は契約・構造チェックの土台であり、OS/ハードウェアレベルの鍵保護（TPM/Secure Enclave等）の完全性を保証するものではない。
