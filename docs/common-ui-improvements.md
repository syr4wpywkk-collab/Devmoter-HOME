# 共通UI改善設計・実装メモ (Refs #339 #340 #341)

## 対象画面・変更範囲
- **#339 機能・統合状態の説明とreadiness簡略化**
  - `apps/home/src/features/integration/ModuleIntegrationPanel.tsx`: 冗長な説明文 (`capabilitiesNote` / `libraryCapabilitiesNote`) を削除。
  - `apps/home/src/features/integration/presentation.ts`: `simplifyReadinessStatus` / `simplifyReadinessCheck` を追加し、内部評価を維持したまま「正常 / 未設定 / 失敗 / 任意」を区別。
  - `apps/home/src/i18n/messages.ts`: readiness ラベルを短い日本語（正常 / 失敗 / 未設定 / 任意）に統一。
- **#340 依存関係カード撤去・起動ガイドのヘルプ移動**
  - `apps/home/src/features/integration/ModuleIntegrationPanel.tsx`: 共通UIから `<Dependencies />` カードを撤去（`dependencyRows` 等の内部依存チェックは維持）。
  - `apps/home/src/pages/ModulePage.tsx`: `<StartGuide />` をモジュール詳細ページから撤去し、ヘルプ導線へ分離。
- **#341 機能有効・無効の独自ピッカー**
  - `apps/home/src/features/integration/feature-picker.ts`: サーバー側強制 (`assertFeatureEnabled`)・依存関係・実行中処理・未対応機能の操作不可を判定するポリシー雛形を追加。
  - 有効化は権限付与を意味しない（既存の認証・認可境界を維持）。

## 実機検証状況
- iPhone Safari / Chromebook 実機での表示・操作確認は **実機未検証**。
