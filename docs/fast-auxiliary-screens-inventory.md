# 既存 FAST 補助画面の機能同等性棚卸し (#327)

Refs: #327, #275, #292, #121, #326, #328

## 1. 方針

- **新規機能は追加しない**（#121 の新機能凍結を維持）。
- **非信頼ブラウザ・生成物のオリジン隔離を維持**（`modules/fast/vite.home.config.ts` の `dist-home` 方針と同様、生成アプリ・生 OpenCode・Remote Browser 等の非信頼コンテンツを HOME 同一オリジンへ無条件に展開しない）。
- **既存 FAST 直接利用を壊さない**。

## 2. 機能別棚卸し一覧

| 機能 / 画面 | 既存コード根拠 (`modules/fast/src/`) | 分類 | 紐付け Issue / 備考 |
| :--- | :--- | :--- | :--- |
| Codex 基本チャット（一覧/読取/新規/送信/中断/承認拒否） | `home-basic-codex.ts`, `codex.ts`, `codex-thread-history.mjs` | **移植済み** | #275, PR #310（`/apps/fast/` 試験的統合済み） |
| 共通シェル・画面遷移・ワークスペースナビ | `app-shell.ts`, `surface-navigation.mjs`, `unified-workspace-nav.ts` | **未対応** | #328, #292（共通ピッカーと接続予定） |
| 設定・プロバイダー管理・初期登録 | `settings.ts`, `setup-wizard.ts`, `api-provider-catalog.mjs` | **未対応** | #326（設計・ポリシー土台を策定） |
| 履歴（Codex / Qwen / 検索） | `chat-history-trigger.mjs`, `codex-thread-history.mjs`, `qwen-chat-history.mjs`, `session-search-query.mjs` | **未対応** | Codex 履歴は一部 #275 で対応済み、横断履歴は個別起票候補 |
| Office 画面・エディタ | `office.ts`, `office-editor.ts`, `office.css` | **未対応** | #360（Office 連携）と調整、新規機能追加なし |
| Math / 数式・計算ツール | FAST 内に専用 `math` モジュールは未存在（#357 Quick 側で新規検討中） | **対象外** | #121 新機能凍結のため FAST 統合では対象外（#357 参照） |
| Skills / Prompt Templates | `prompt-templates.ts`, `prompt-template-core.mjs` | **未対応** | 個別起票候補（設定・プロンプト管理統合後） |
| MCP 結果・連携 | `mcp-result.ts` | **未対応** | #391（Agent MCP 管理）と重複しない範囲で個別起票候補 |
| Remote Browser | `remote-browser.ts`, `remote-browser.css` | **隔離必須** | 非信頼ブラウザ出力のため同一オリジン直結禁止・オリジン隔離必須 |
| 生成アプリプレビュー / 生 OpenCode / Devin / Qwen | `opencode.ts`, `devin-chat.ts`, `qwen-chat.ts` | **隔離必須 / 対象外** | `vite.home.config.ts` で明示的に除外済み。非信頼生成物はオリジン隔離必須 |
| Control Center / Workspace Control / System Panel / Dev Workflows | `control-center.ts`, `workspace-control.ts`, `workspace-tools.ts`, `system-panel.ts`, `dev-workflows-ui.ts`, `workflow.ts` | **未対応** | #292 共通シェル統合後に段階的に個別起票 |
| IPA / APK / 新規プロバイダー / 自動更新 | `ios/`, `android/` | **対象外** | #121 / 各 Issue の非対象事項 |

## 3. 残件とフォローアップ

- 本棚卸しにより「未対応」と判定された補助画面（Office, Prompt Templates, MCP 表示, Control Center, 履歴検索等）は、#326（設定基盤）および #328（共通シェル・遷移基盤）の受け入れ完了後に個別 Issue として起票・段階移行する。
- 「隔離必須」の Remote Browser および生成物プレビューは、HOME 同一オリジン（`/apps/fast/`）へ混在させない。
- 実ブラウザ・実機での各補助画面の挙動確認は **実機未検証**。
