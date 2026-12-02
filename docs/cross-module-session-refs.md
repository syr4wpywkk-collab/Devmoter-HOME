# Cross-Module Session References (`cross-module-session-refs`) 設計方針

関連 Issue: #364 (調整: #121, #275, #335, #341)

## 1. 現行コードの実装状況

- `modules/fast/devmoter.module.json` および `modules/fast/server/home-integration-contract.mjs` において、`cross-module-session-refs` は `status: "not-integrated"` として宣言されている。
- 呼び出し可能な HTTP エンドポイントは公開されておらず、`modules/fast/test/home-integration.test.mjs` にて `not-integrated` な capability が `endpoints` を持たないこと・成功扱いされないことが検証されている。
- #121 の機能凍結方針に従い、未実装の新規連携機能は設計・承認待ちとし、UI/API 上で成功表示を偽装しない。

## 2. 設計原則（Local-first / BYOK / 最小権限）

- **同一 HTTPS 入口**: 既存の統合契約 (`home-summary` 等) のみ同一 HTTPS 入口から提供し、新規の外部通信や暗黙の権限付与を行わない。
- **主体バインディングと別主体拒否**: セッション参照は必ず発行主体（`subject` / `owner`）およびモジュール識別子に紐付け、別主体からの参照・解決要求は常に拒否（fail-closed）する。
- **ID・履歴・失効の検証**:
  - セッション ID は形式・存在・主体一致を検証する。
  - 履歴参照は承認済みの最小メタデータに限定し、プロンプト本文・生出力・秘密情報を露出しない。
  - 失効・取消済み（revoked / expired）のセッション参照は即座に拒否し、キャッシュやフォールバックで再利用しない。
- **障害分離**: 参照先モジュールが停止（`offline`）・未設定（`not_declared` / `unavailable`）・認可拒否（`unauthorized`）の場合でも、呼び出し元を巻き込んでクラッシュさせず、状態を正直に報告する。

## 3. 検証マトリクス（設計・現行契約）

| ケース | 期待挙動 | 現行実装での扱い |
| --- | --- | --- |
| 正常（同一主体・有効ID） | 承認済み最小メタデータのみ返却 | 未実装（`not-integrated`） |
| 異常（不正ID・形式違反） | 400 / 拒否（fail-closed） | 契約テストで endpoint 非公開を確認 |
| 認可拒否（別主体参照） | 403 / 拒否（別主体へ情報非露出） | 未実装（設計のみ） |
| 停止・未設定 | `offline` / `unavailable` を正直に報告 | `not-integrated` として非公開 |
| 取消・失効 | 即時拒否・再利用不可 | 未実装（設計のみ） |
| 実機確認 | iPhone Safari / 実機環境での確認 | **実機未検証** |
