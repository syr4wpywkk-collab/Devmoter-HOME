# BASE Memory Content Integration (`base-memory-content`) 設計方針

関連 Issue: #365 (関連: #241, 調整: #121, #275, #335, #341)

## 1. 現行コードの実装状況

- `modules/fast/devmoter.module.json` および `modules/fast/server/home-integration-contract.mjs` において、`base-memory-content` は `status: "not-integrated"` として宣言されている。
- 呼び出し可能な HTTP エンドポイントは公開されておらず、`modules/fast/test/home-integration.test.mjs` にて `not-integrated` な capability が `endpoints` を持たないこと・成功扱いされないことが検証されている。
- #121 の機能凍結方針に従い、未実装の新規メモリー内容連携は設計・承認待ちとし、UI/API 上で成功表示を偽装しない。

## 2. 設計原則（明示許可・最小データ・削除/失効）

- **明示許可（Explicit Consent）**: 暗黙の読み取り・同期・外部送信を行わず、ユーザーまたは管理者の明示的な許可がある場合のみ連携対象とする。
- **最小データ原則（Data Minimization）**: 連携対象は承認された最小限のフィールドに限定し、秘密情報（API キー、トークン、認証情報、生ログ）を含めない。
- **削除・失効（Deletion / Revocation）**: 削除または失効されたメモリー内容は即座に参照不可とし、キャッシュや要約へ残存させない。
- **Local-first / BYOK / 障害分離**: BASE が未設定・停止・認可拒否・異常応答の場合でも、FAST や HOME の他機能を停止させず、状態を正直に報告する。

## 3. 検証マトリクス（設計・現行契約）

| ケース | 期待挙動 | 現行実装での扱い |
| --- | --- | --- |
| 正常（明示許可・最小データ） | 承認済み最小データのみ返却 | 未実装（`not-integrated`） |
| 異常（不正ペイロード・欠損） | 拒否・境界値で遮断 | 契約テストで endpoint 非公開を確認 |
| 認可拒否（未許可主体/スコープ不足） | 403 / 拒否（fail-closed） | 未実装（設計のみ） |
| 停止・未設定（BASE 停止/未設定） | `unavailable` / `not-integrated` を正直に報告 | `not-integrated` として非公開 |
| 取消・削除（削除/失効後） | 即時参照不可 | 未実装（設計のみ） |
| 実機確認 | iPhone Safari / 実機環境での確認 | **実機未検証** |
