# 秘密非露出・監査ログ・メモリ対策設計 (#377)

## 1. 目的と位置づけ

- 親Epic: `#366`（オーナー承認済みのVault限定新機能例外。安全性を性能より優先）
- 対象Issue: `#377`
- 原則: API・ログ・エラー・ブラウザ保存・キャッシュ・クラッシュダンプ・一時ファイル・メモリ保持の全面で秘密値を露出させない。AIへの秘密値提供禁止。

## 2. 現行コードの監査結果

- `packages/security-contracts/src/index.mjs`:
  - `validateAuditRecord()` が `SECRET_KEYS`（`password`, `secret`, `token`, `api_key`, `authorization`, `cookie`, `private_key`, `recovery_key` 等）に一致するフィールド名を拒否している。
  - 一方で、ネストされたオブジェクトや文字列値の中に埋め込まれた秘密パターン（例: `sk-...`, `ghp_...`, `-----BEGIN ... PRIVATE KEY-----`, Bearer トークン等）の検出・マスキング共通ヘルパーは未整備であった。
- `apps/home/server/`:
  - サーバー側でトークンや認証を扱うが、エラーメッセージやログ出力時に合成秘密を用いた回帰テストが Vault 領域として独立していなかった。

## 3. 対策方針

1. **API / ログ / エラー出力のマスキング**:
   - 既知の秘密プレフィックス・PEM鍵・Bearer トークン・認証ヘッダ値を検出する `scanForSecretLeak()` と、マスク置換する `redactSecrets()` を `packages/security-contracts` に追加し、監査ログ・エラー出力・APIレスポンスの境界で利用可能にする。
2. **ブラウザ保存・キャッシュ・一時ファイル**:
   - Vault の生秘密値を `localStorage` / `sessionStorage` / IndexedDB / HTTP キャッシュ / 一時ファイルに保存しない。
3. **クラッシュダンプ・メモリ保持と消去保証の限界**:
   - **OS・言語上の限界（重要）**:
     - JavaScript / Node.js（V8）では文字列がイミュータブルかつ GC 管理下にあるため、メモリ上の秘密文字列を確実にゼロクリアする保証は言語仕様上不可能である。
     - Rust（`modules/security-agent/core/`）では `zeroize` 等によるバッファ消去が可能だが、OS のスワップ・ハイバネーション・コアダンプ・コンパイラ最適化・CPU キャッシュによる残留を完全に防ぐ保証はない（root 権限によるホスト侵害は Threat Model 上も Out of Scope）。
   - したがって、秘密値は可能な限り短命な `Uint8Array` / `Buffer` として扱い、使用後に `.fill(0)` で上書きしつつ、プロセスレベルでのコアダンプ無効化（`RLIMIT_CORE=0`）を推奨する。

## 4. 未検証範囲と保証限界

- **実機未検証**: 実機メモリダンプ・クラッシュダンプ採取による残留検証は未実施。
- 合成秘密を用いた自動回帰テストは `packages/security-contracts/test/vault-policy.test.mjs` で実施する。
