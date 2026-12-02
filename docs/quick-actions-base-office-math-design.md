# Quick Actions 設計・方針: データベース管理 (#354)・ドキュメント作成 (#356)・数式・計算ツール (#357)

## 1. 目的と位置づけ

本ドキュメントは、HOME の Quick Actions における以下 3 件の Issue について、現行実装で既に満たされている点と未実装・承認待ちのギャップを切り分け、最小権限・Local-first / BYOK・同一 HTTPS 入口・障害分離の原則に沿った設計方針を定める。

- **#354**: `[PDF改善][Quick] データベース管理` (対象モジュール: `base`)
- **#356**: `[PDF改善][Quick] ドキュメント作成` (対象モジュール: `office`)
- **#357**: `[PDF改善][Quick] 数式・計算ツール` (対象モジュール: `math-engine`)

未実装の新機能・UI については `#121` に従い設計・承認待ちとし、現行 UI で成功表示や利用可能表示を偽装しない。

---

## 2. 現行実装で既に満たされている点

1. **Quick Actions の誠実な導線 (`apps/home/src/features/quick-actions/actions.ts`, `QuickActions.tsx`)**
   - `manage-databases` (`target: "database"`), `create-document` (`target: "office"`), `calculator` (`target: "mathematics"`) はすべて `status: "planned"` として定義されている。
   - 未実装であることを明示する文言 (`actions.detail.database`, `actions.detail.document`, `actions.detail.math`) を表示し、各モジュールの `ModulePage` へ誘導している。
   - `apps/home/test/ui-logic.test.ts` により、全 Quick Action が `planned` であること・未実装/不可の文言を含むことがテストで担保されている。
2. **モジュール契約 (`modules/*/devmoter.module.json`)**
   - `base`: `kind: "service"`, `inbound: "loopback"`。`rest-api`, `audit-log`, `backup-restore` が `available`、`admin-ui` が `planned`。
   - `office`: `kind: "library"`, `inbound: "none"`。`pptx`, `pdf`, `xlsx`, `document-operations`, `ooxml-safety`, `math-engine-interface` が `available`、`docx` が `not-integrated`、`editor` (HOME からの文書作成) が `planned`。
   - `math-engine`: `kind: "library"`, `inbound: "none"`。`formulas` (CLI / WASM) が `available`、`calculator` (HOME の計算ツール) が `planned`。
3. **統合パネル (`ModuleIntegrationPanel.tsx`, `StartGuide.tsx`)**
   - `ModulePage` 上で各モジュールの実際の稼働状態・機能一覧・起動手順を表示している。

---

## 3. 各 Issue のギャップと設計方針（承認待ち）

### 3.1 #354: データベース管理 (`base`)
- **要件**: 既存 BASE 管理機能への認可済み導線。任意 SQL や管理権限を新設しない。
- **ギャップ**:
  - HOME サーバー (`apps/home/server/`) に BASE 管理機能へのプロキシ/ゲートウェイ導線が存在しない。
  - `base` の `admin-ui` capability は `planned`。
- **設計方針**:
  - 同一 HTTPS 入口配下に BASE 管理導線を設ける場合も、HOME セッション認証 (`home-auth`) と同一オリジン検証を必須とし、`auth off` モードや未認証状態では閉鎖（fail-closed）する。
  - 任意 SQL 実行エンドポイントや新規の管理権限は設けない。BASE が既に公開する認可済み操作のみに限定する。
  - BASE が停止中 (`stopped`) または未設定 (`unconfigured`) の場合は、503 / 未接続状態を誠実に返し、成功表示を偽装しない。

### 3.2 #356: ドキュメント作成 (`office`)
- **要件**: 既存 Office の対応形式選択・作成へ接続 (`#122`, `#246`)。
- **ギャップ**:
  - `office` は `kind: "library"` であり独立した HTTP runtime を持たない。
  - `editor` (HOME からの文書作成) は `planned`。
- **設計方針**:
  - 接続対象は `office` が `available` として宣言している既存対応形式 (`pptx`, `pdf`, `xlsx`) に限定し、`not-integrated` である `docx` は選択対象に含めない。
  - 実際の作成 UI / 実行経路の追加は `#121`, `#122`, `#246` の承認後に実装する。

### 3.3 #357: 数式・計算ツール (`math-engine`)
- **要件**: 既存 Math Engine の計算 UI へ接続。未実装 UI は設計・承認待ち (`#247`)。
- **ギャップ**:
  - `math-engine` は `kind: "library"` (Rust CLI / WASM) であり、HOME 側の計算 UI (`calculator`) は `planned`。
- **設計方針**:
  - 既存の `formulas` capability (CLI / WASM) を利用する計算 UI は `#121`, `#247` の承認後に実装する。
  - 未承認・未実装の間は `status: "planned"` を維持し、ローカル完結 (egress なし) を前提とする。

---

## 4. 状態遷移・テスト観点

各導線は以下の 6 状態を区別して扱う（テストで検証可能なポリシーは `apps/home/test/quick-action-module-policy.test.ts` で検証し、実ブラウザ・実サービス連携は **実機未検証** とする）。

| 状態 | 期待される振る舞い |
| --- | --- |
| 正常 (available + authorized) | 承認済み・実装済み機能のみ実行可能（未実装機能は `planned` のまま案内） |
| 異常 (error / invalid) | 内部エラー詳細や秘密情報を露出せずエラー表示 |
| 認可拒否 (unauthorized) | Fail-closed で拒否し、未認証のまま実行しない |
| 停止 (stopped) | サービス停止中として案内し、成功表示を偽装しない |
| 未設定 (unconfigured) | 環境変数未設定・未接続として案内 |
| 取消 / 未実装 (cancelled / planned) | 操作取消時は状態を変更せず、未実装機能は設計・承認待ちとして扱う |
