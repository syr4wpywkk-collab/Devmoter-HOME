# 復旧鍵の露出・保存経路監査（#349）

## 1. 現行コードの照合結果
- `apps/home/src/features/auth/recovery-methods.ts` および `apps/home/src/features/auth/AuthCenter.tsx` を確認した結果、HOME UI は復旧鍵の秘密値そのものを生成・保持・表示していない。
- 表示されるのはオフライン復旧CLIコマンド（`devmoter recovery key init` / `test` / `rotate` / `revoke --id KEY_ID` / `add`）および鍵のメタデータ（`keysActive`, `rotationDue`, `testDue` 等）のみであり、表示文字列は秘密鍵ではなく識別子・状態メタデータである。

## 2. 保存・露出経路の監査方針（合成秘密による検証）
以下の経路に復旧鍵の秘密値（および合成秘密テストトークン）が残留しないことを監査対象とする：
- **ブラウザストレージ**: `localStorage` / `sessionStorage` / `IndexedDB` / `Cache Storage` に復旧鍵や復号済み秘密を保存しない。
- **API レスポンス・ヘッダ**: 復旧鍵関連エンドポイントは `Cache-Control: no-store` を付与し、一覧・状態APIは識別子（`keyId`）と期限・状態のみを返す。
- **ログ・サーバー保存**: サーバー側には非可逆検証可能な形式（ハッシュまたは公開鍵/検証子）のみを保存し、平文の復旧鍵をファイル・DB・標準出力ログに残さない。

## 3. 運用・設計方針（#231 #67 連携）
- **発行時のみ表示**: 復旧鍵の秘密値は CLI 等での発行時に一度だけ表示し、再表示不可とする。
- **失効・再発行**: `devmoter recovery key revoke --id KEY_ID` により旧鍵を失効させ、予備鍵（`keysActive >= 2`）を維持した上で再発行する。
- **実機未検証**: iPhone Safari / Chromebook 実機ブラウザでのストレージ・キャッシュ残留監査は実機未検証。
