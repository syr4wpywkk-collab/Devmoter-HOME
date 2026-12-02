# FAST 共通シェル・画面遷移統合設計 (#328)

Refs: #328, #292, #275, #121

## 1. 担当範囲と原則

- #292 の共通ピッカー（HOME 側ナビゲーション・プロジェクト選択）と FAST 固有画面（`/apps/fast/`）の接続に限定する。
- **同一 HTTPS オリジン**: 戻る/進む/再読込/深いリンク（`?surface=...` 等）を `/apps/fast/` 配下で完結させ、loopback 直リンクや追加公開ポートを使用しない。
- **直接 FAST 利用の維持**: 既存の `modules/fast/` 単独起動・直接利用時の `surface-navigation.mjs` 挙動を破壊しない。

## 2. 画面遷移・状態契約

- **深いリンクと再読込**: `/apps/fast/?surface=<surface>` 形式のクエリパラメータを正規化し、許可されたサーフェスのみを受け入れる（未知・非公開サーフェスは既定値へフォールバック）。
- **戻る / 進む (`popstate`)**: `history.pushState` / `replaceState` により履歴整合性を保ち、HOME への戻り導線（`/`）と FAST 内遷移を混同しない。
- **セッション保持**: 同一 HTTPS オリジン内の遷移で HOME オーナーセッションおよび FAST セッションを維持し、認証切れ（401）時は再認証へ誘導する。
- **未保存警告**: 入力中のドラフトや未保存の設定変更がある状態で離脱・画面切替を行う場合、明示的な確認（`confirmDiscardUnsavedChanges`）を挟む。
- **モバイルキーボード・Safe Area**: `modules/fast/src/visual-viewport.mjs` および CSS `env(safe-area-inset-*)` を継承し、iPhone Safari 等での入力欄隠れを防ぐ。

## 3. 検証計画

- **単体テスト**: 深いリンク正規化、不正サーフェスのフォールバック、未保存変更ガード、直接 FAST モード互換性を `apps/home/test/fast-shell-navigation.test.ts` で検証する。
- **実機未検証項目**: iPhone Safari での戻る/進む/再読込、モバイルキーボード表示時の viewport 追従、safe area 表示は **実機未検証**。
