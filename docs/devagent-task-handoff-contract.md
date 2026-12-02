# DevAgent タスク引き渡し契約（設計・承認待ち）

Refs: #361, #121, #275, #335, #341

## 1. 現行コード確認結果

- `packages/contracts/INTEGRATION.md`（「Deliberately deferred cross-product contracts」）にて、FAST ↔ DevAgent 間のタスク引き渡しエンベロープ（idempotency, cancellation ownership, terminal-state ownership, capability ceilings, budgets, audit correlation）は意図的に先送り（deferred）されている。
- 現行の `@devmoter/contracts` にはタスク引き渡し契約・バリデータは未実装であり、関連ケーパビリティの真実のステータスは `not-integrated`（または `planned`）である。
- 本ドキュメントおよび `packages/contracts/src/integration/task-handoff.ts` の土台実装は、承認待ちの設計仕様および最小のポリシー検証雛形を提供するものであり、既存エンドポイントの挙動を変更したり、未実装機能を `available` として偽装したりしない。

## 2. 設計要件（#361）

1. **主体（Principal）と対象（Target）**
   - 引き渡し元（`sourcePrincipal`）および引き渡し先（`targetModule`）は、Security Agent 語彙（`KIND:ID` 形式、例: `service:fast`, `service:home`）およびレジストリ上のモジュールIDで明示する。
   - 自己宛引き渡し（同一モジュール・同一主体へのループ）は禁止する。
2. **明示承認（Explicit Approval）**
   - タスク引き渡しは暗黙に実行してはならず、`explicitApproval: true` および承認者（`approvedBy`）の記録を必須とする。
   - 未承認または承認者不明のリクエストはフェイルクローズで拒否する。
3. **重複防止（Idempotency）**
   - すべての引き渡しエンベロープに一意な `idempotencyKey` を必須とし、再送・タイムアウト時の二重実行を防止する。
4. **結果照合・所有権（Result Reconciliation & Ownership）**
   - 取消所有権（`cancellationOwner`）と終了状態所有権（`terminalStateOwner`）を明示し、双方のモジュールで状態が食い違わないようにする。
   - `requestId` / `correlationId` により監査ログと結果を照合する。
5. **能力上限・予算・秘密非露出**
   - `capabilityCeilings` により引き渡し先が行使できる権限の上限を明示し、暗黙の権限拡大を禁止する。
   - エンベロープに API キー・トークン等の秘密情報を含めない。

## 3. 実機検証・今後のゲート

- 実機での FAST ↔ DevAgent 間 HTTPS 疎通、取消・タイムアウト・重複送信の挙動は **実機未検証**。
- 本契約の有効化には Integration Core のレビューおよび各モジュール側マニフェストの更新が必要（#121）。
