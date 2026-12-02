# 横断プロジェクト参照（cross-module-project-refs）契約（設計・承認待ち）

Refs: #363, #121, #249, #325, #275, #335, #341

## 1. 現行コード確認結果

- `packages/contracts/INTEGRATION.md`（「Deliberately deferred cross-product contracts」）にて、`stable cross-module project and AI-session references` は意図的に先送り（deferred）されている。
- 現行の `@devmoter/contracts` には `cross-module-project-refs` の型定義・ID検証・所有権・削除時整合性チェックは未実装である。
- 本ドキュメントおよび `packages/contracts/src/integration/project-refs.ts` の土台実装は、承認待ちの設計仕様および最小のポリシー検証雛形を提供する。

## 2. 設計要件（#363）

1. **ID 形式と安全性**
   - 参照は `ownerModule`（kebab-case のモジュールID）と `projectId`（安全な識別子文字のみ、パストラバーサル `..` / `/` / `\` / `%` / URL 形式を禁止）の組で表現する。
   - 秘密情報を含むフィールドや生のファイルパスを外部参照IDとして露出しない。
2. **所有権（Ownership）**
   - 各プロジェクト参照は単一の `ownerModule` および `ownerPrincipal` に属する。
   - 参照元モジュール（`consumerModule`）が、所有モジュールの許可なくプロジェクトの所有権を変更・削除・上書きすることを禁止する。
3. **削除時整合性（Deletion Integrity）**
   - 所有モジュール側でプロジェクトが削除される際、他モジュールからの参照が残存する場合は整合性エラー（dangling reference）として検出可能にする。
   - 暗黙のカスケード削除は行わず、明示的な参照解除または削除マーク（tombstone）による整合性検証を行う。

## 3. 実機検証・今後のゲート

- 実機での複数モジュール間（FAST / DevAgent / BASE 等）のプロジェクト作成・参照・削除フローは **実機未検証**。
- 本契約の有効化には Integration Core のレビューおよび各モジュール側での実装が必要（#121）。
