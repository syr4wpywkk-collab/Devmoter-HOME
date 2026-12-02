# Phase 4 設計: Microsoft Graph 操作の最小権限化 (Refs #173)

> [!IMPORTANT]
> 本ドキュメントおよび対応する共通ポリシー基盤コード（`packages/integration-qa/phase-4/policy.mjs`）は Phase 4 の設計および検証用参照実装であり、**そのまま本番の認可境界として使えるものではない**。本番適用時は、OS キーチェーン / 暗号化トークンストアおよび実 OAuth クライアントと統合する必要がある。

## 1. 目的と前提原則

Microsoft Graph API を利用したメール・カレンダー・会議・ファイル連携において、過剰な権限（例: `Mail.ReadWrite` や `Directory.ReadWrite.All` の常時付与）を排除し、操作別の最小権限化と OAuth トークン分離を実現する。

- **最小権限の原則（Least Privilege）**: 読み取り専用操作に書き込みスコープを要求しない。
- **暗黙の権限付与禁止**: 追加スコープが必要な場合は、実行前にユーザーの明示同意（Incremental Consent）を得る。
- **秘密情報保護**: `client_secret`、Access Token、Refresh Token をフロントエンド・ログ・Git に残さない。

## 2. 操作別スコープ対応表（Operation-to-Scope Mapping）

| 操作名 (`operation`) | 説明 | 必要最小スコープ | 承認レベル |
| :--- | :--- | :--- | :--- |
| `mail.read` | メール一覧・本文の読み取り | `Mail.Read` | 読み取り（自動可） |
| `mail.send` | メールの新規送信・返信 | `Mail.Send` | **単回明示承認必須** |
| `calendar.read` | 予定表の読み取り | `Calendars.Read` | 読み取り（自動可） |
| `calendar.write` | 予定の作成・更新 | `Calendars.ReadWrite` | **単回明示承認必須** |
| `meeting.transcript.read` | オンライン会議の文字起こし取得 | `OnlineMeetingTranscript.Read.All` | 同意検証 + 読み取り |
| `user.profile.read` | サインインユーザーの基本情報取得 | `User.Read` | 読み取り（自動可） |

未定義の操作や、要求された操作に対してトークンの保持スコープが不足している場合は、**Fail-Closed（拒否）**とする。

## 3. OAuth 分離（OAuth Separation）

- **読み取り用と書き込み用の分離**: 可能な限り、日常的なコンテキスト取得用の読み取りトークンと、明示承認時にのみ使用する書き込み用トークン（またはステップアップ認可）を分離する。
- **テナント / アプリケーション境界**: セルフホスト / BYOK 環境では、ユーザー自身が登録した Azure AD / Entra ID アプリケーション（Public Client + PKCE 推奨）を使用し、開発者側の中央集権サーバーにトークンを預けない。
- **スコープの動的検証**: ツール実行層は API 呼び出し前に、保持トークンの `scopes` が当該 `operation` の最小スコープを含んでいるか検証し、過剰な書き込み操作を防ぐ。

## 4. 秘密情報保護（Secret Protection）

1. **フロントエンド非露出**: Access Token / Refresh Token はバックエンド（ローカルデーモン）または OS セキュアストレージにのみ保持し、ブラウザの `localStorage` やフロントエンドのメモリに平文で渡さない。
2. **ログマスキング**: 監査ログ・デバッグログには `Authorization` ヘッダやトークン文字列を出力せず、マスク済みプレースホルダ（例: `[REDACTED]`）に置換する。
3. **Git 保護**: `.env` や認証キャッシュファイルは `.gitignore` 対象とし、テストコードにもダミー値のみを使用する。
