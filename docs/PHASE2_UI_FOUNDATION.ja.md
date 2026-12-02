# Phase 2 UI基盤設計（Issue #183 / #184 / #185）

本ドキュメントは、DevMoter HOME における Phase 2 UI 基盤トラック（#183 デザイントークンと視覚回帰テスト、#184 タブレット・デスクトップのレスポンシブ設計、#185 モデル選択UIの共通仕様）の設計方針・ファイル構成・検証手順を定義する。

## 設計原則

- **ローカルファースト / セルフホスト / BYOK**: 外部クラウド依存を持たず、ローカル実行環境およびユーザー自身の API キー（BYOK: Bring Your Own Key）を前提とした状態設計とする。
- **非破壊的導入**: 既存の UI コンポーネントや既存テストを変更せず、`packages/ui/src/phase2/` 配下に独立した基盤として追加する。

---

## 1. デザイントークンと視覚回帰テスト（#183）

- **トークン定義**: `packages/ui/src/phase2/tokens.css`
  - セマンティックカラー（`--dm-bg-canvas`, `--dm-bg-surface`, `--dm-text-primary`, `--dm-border-default`, `--dm-accent-primary`, `--dm-status-success` 等）を CSS Custom Properties として定義する。
  - スペーシング（`--dm-space-1` 〜 `--dm-space-8`）、タイポグラフィ（`--dm-font-sans`, `--dm-font-mono`, `--dm-text-sm` 〜 `--dm-text-xl`）、角丸・シャドウ・z-index を統一する。
  - ダークテーマ対応として `[data-theme="dark"]` セレクタでオーバーライド可能な構造とする。
- **視覚回帰テスト雛形**: `modules/fast/e2e/visual/phase2.test.mjs`
  - Playwright 等のブラウザ実行環境を用いて、デスクトップ（1280x800）・タブレット（768x1024）・モバイル（375x812）のスクリーンショット比較および主要レイアウト崩れを検証する雛形を配置する。

---

## 2. タブレット・デスクトップのレスポンシブ設計（#184）

- **レスポンシブ基盤**: `packages/ui/src/phase2/responsive.css`
  - モバイルファーストを基本としつつ、タブレット（`min-width: 768px`）およびデスクトップ（`min-width: 1024px`, `min-width: 1280px`）向けのレイアウトプリミティブを提供する。
  - `.dm-shell`: サイドバー + メインコンテンツのレスポンシブグリッド（モバイルは1カラム、タブレット以上はサイドバー展開）。
  - `.dm-container`: 最大幅制限と余白の統一。
  - `.dm-hide-mobile` / `.dm-hide-desktop`: ブレークポイント別の表示制御ユーティリティ。

---

## 3. モデル選択UIの共通仕様（#185）

- **状態モデル**: `packages/ui/src/phase2/model-selection.ts`
  - BYOK / ローカルモデル（Ollama 等）を統一的に扱う `ModelProviderKind`（`'local' | 'byok'`）および `ModelOption` 型を定義する。
  - 選択状態（`ModelSelectionState`）をイミュータブルな純粋関数で操作する:
    - `createInitialModelSelectionState(options, defaultModelId?)`: 初期状態の生成（利用可能なデフォルトモデルの自動選択を含む）。
    - `selectModel(state, modelId)`: モデル選択の更新（存在しない ID や無効化されたモデルへのフォールバック制御）。
    - `filterModels(state, query, providerFilter?)`: 検索クエリとプロバイダー種別によるフィルタリング。
    - `getSelectedModel(state)`: 現在選択中のモデル取得。

---

## 検証手順

1. **型チェック・単体テスト**:
   ```bash
   npm run typecheck
   npm test
   ```
   `packages/ui/test/phase2.test.ts` により、トークン・レスポンシブCSSの存在および `model-selection.ts` の状態遷移ロジックを検証する。
2. **視覚回帰 E2E テスト（実行環境がある場合）**:
   `modules/fast/e2e/visual/phase2.test.mjs` を Playwright 環境で実行し、各ビューポートでの表示を確認する。
