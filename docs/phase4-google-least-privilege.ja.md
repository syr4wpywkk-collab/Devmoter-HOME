# Phase 4: Google Drive / Calendar 操作の最小権限設計（Issue #174）

## 1. 目的と基本原則

DevMoter HOME における Google Drive / Google Calendar 連携について、OAuth 2.0 スコープの最小化、段階的同意（Incremental Authorization）、明示的ユーザー承認、および秘密情報保護の設計を定義する。

- **ローカルファースト / セルフホスト / BYOK**: OAuth クライアントシークレット・Refresh Token・Access Token はセルフホストサーバー側の安全なストレージにのみ保持し、フロントエンドへ渡さない。
- **最小権限の原則**: 広範な全アクセススコープ（例: `https://www.googleapis.com/auth/drive` や `https://www.googleapis.com/auth/calendar`）を原則使用せず、操作に必要な最小スコープのみを要求する。
- **暗黙の権限付与・外部送信の禁止**: 予定の外部招待送信、ファイル共有設定の変更、ファイル削除・更新は必ずユーザーの明示承認を必須とする。

---

## 2. 操作分類と最小 OAuth スコープ

### 2.1 Google Drive

| 操作種別 | 対象操作例 | 推奨最小スコープ | 禁止・非推奨スコープ | 明示承認 |
| :--- | :--- | :--- | :--- | :--- |
| **読み取り (Read)** | ユーザーが選択したファイルの参照・メタデータ取得 | `https://www.googleapis.com/auth/drive.readonly` または `drive.metadata.readonly` | `drive`（フルアクセス） | 不要 |
| **作成・更新 (Write)** | アプリが作成したドキュメントの保存・更新 | `https://www.googleapis.com/auth/drive.file` | `drive`（全ファイル書き込み） | **必須** |
| **共有・削除 (High-risk)** | 共有リンク発行、権限付与、ファイル削除 | `drive.file`（対象限定） | `drive` | **必須**（高リスク確認） |

### 2.2 Google Calendar

| 操作種別 | 対象操作例 | 推奨最小スコープ | 禁止・非推奨スコープ | 明示承認 |
| :--- | :--- | :--- | :--- | :--- |
| **読み取り (Read)** | 空き時間確認、予定一覧・詳細取得 | `https://www.googleapis.com/auth/calendar.readonly` または `calendar.events.readonly` | `calendar`（フルアクセス） | 不要 |
| **予定作成・更新 (Write)** | 自分のカレンダーへの予定登録・変更 | `https://www.googleapis.com/auth/calendar.events` | `calendar`（設定・ACL変更含む） | **必須** |
| **外部招待・削除 (High-risk)** | 参加者への招待メール送信、予定削除 | `https://www.googleapis.com/auth/calendar.events` | `calendar` | **必須**（送信先・影響範囲を明示） |

---

## 3. 段階的同意（Incremental Authorization）と承認境界

1. **初期連携時**: 読み取り専用スコープ（`*.readonly`）のみを要求し、書き込みスコープを同時に要求しない。
2. **書き込み操作時**: ユーザーが初めて作成・更新・送信・削除を実行するタイミングで、対象操作のプレビューとともに関連スコープの追加同意および操作の明示承認を求める。
3. **ポリシー判定**:
   - スコープ不足時: `DENY`（`INSUFFICIENT_SCOPE`）を返し、暗黙に権限昇格を行わない。
   - 書き込み・送信・削除で明示承認がない場合: `DENY`（`APPROVAL_REQUIRED`）を返す。

---

## 4. 秘密情報保護

- Access Token / Refresh Token / Client Secret はサーバーメモリおよび暗号化/権限制限されたローカルファイルでのみ扱う。
- フロントエンドには「連携状態（接続済み/未接続）」「付与済みスコープ一覧」「アカウント表示名」など非機密メタデータのみを返す。
- エラーログやデバッグ出力では `access_token`, `refresh_token`, `client_secret`, `Authorization` ヘッダを必ずマスクする。

---

## 5. 受け入れ基準

- [ ] Drive / Calendar ともにフルアクセススコープ（`drive`, `calendar`）を要求せず、最小スコープのみを許可リストで管理する。
- [ ] 書き込み・外部招待送信・共有変更・削除はすべてユーザーの明示承認を必須とし、未承認時は拒否される。
- [ ] スコープ不足時に暗黙の再認可や自動昇格を行わない。
- [ ] トークン・シークレットがフロントエンド・ログ・Git に残らない。
