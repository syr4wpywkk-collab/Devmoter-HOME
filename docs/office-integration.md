# Office 連携 設計・現状整理（#360）

- 対象 Issue: `#360`（`[PDF改善][連携] Office連携`）
- 関連 Issue / 方針: `#121`、`#246`、`#275`、`#335`、`#341`
- 原則: Local-first / BYOK / 最小権限 / 秘密非露出 / 明示的操作 / 障害分離

## 1. 現行実装と不足の切り分け

### 既に満たされている点
- **モジュール契約・登録**: `modules/office/devmoter.module.json` および `packages/module-registry/src/modules.ts` に `office` モジュールが定義されている。
  - `kind: "library"`、`boundary.inbound: "none"`（独立した HTTP runtime は持たない）
  - `available`: `pptx`, `pdf`, `xlsx`, `document-operations`, `ooxml-safety`, `math-engine-interface`
  - `not-integrated`: `docx`, `base-artifact-metadata`, `fast-devagent-consumption`
  - `planned`: `editor`（HOME からの文書作成）
- **HOME 画面・状態報告**: `apps/home/src/App.tsx` の `#/office` ルートで `ModulePage` が `devmoter.module.json` の capability と統合状態を正直に表示する。`QUICK_ACTIONS` の `create-document` も `#/office` へ案内する。

### 不足・未実装（#121 により設計・承認待ち）
- **FAST / DevAgent からの利用配線（`fast-devagent-consumption`）** および **HOME からの文書作成 UI（`editor`）** は未結合・未実装。
- `#121` に従い、未結合の機能を稼働中のように偽装表示しない。

## 2. 設計方針（承認後の実装要件）

1. **in-process ライブラリ境界の維持**: `office` は `library` であり、独立した外部向け HTTP ポートを開かない。
2. **認可済み文書操作**: FAST / DevAgent 等から `document-operations` を呼び出す場合も、呼び出し元の認可済みコンテキスト（`caller_embedded`）と `ooxml-safety` の入力制限を必須とする。
3. **状態報告**: `ModulePage` および統合 QA で `available` / `not-integrated` / `planned` を区別して報告する。

## 3. 検証・テスト観点

| 観点 | 期待挙動 | 状態 |
| --- | --- | --- |
| 正常（契約・状態表示） | `office` モジュール定義と capability 状態が整合し、`#/office` で確認できる | `registry.test.ts` / `integration-qa.test.ts` |
| 異常・認可拒否 | ライブラリ単体は `inbound: "none"` で直接外部公開されない | `contracts.test.mjs` |
| 停止・未設定 | `not-integrated` / `planned` は未統合・計画中として表示される | `ModulePage` |
| 文書作成・取消 | HOME からの文書作成 UI は `#121` により未実装（設計・承認待ち） | 実機未検証 |
