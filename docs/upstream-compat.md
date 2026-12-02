# 上流ランタイム互換性・実プロトコル契約テスト

- 対象Issue: #169
- 状態: テスト実装案・実ランタイム未検証
- 対象モジュール: modules/fast
- 実行方式: オーナーによる明示的な手動実行
- 通常CI: 対象外

## 1. 目的

CodexおよびOpenCodeのプロトコル変更を検出し、
DevMoterが未確認の互換性を保証することを防止する。

既存のモックテストは引き続き維持する。
本テストはモックではなく実際の上流CLIを起動する。

## 2. 固定検証対象

| ランタイム | 固定バージョン | 検証状態 |
| --- | --- | --- |
| Codex | 0.160.0 | 未検証 |
| OpenCode v1 | 1.19.5 | 未検証 |
| OpenCode v2 | 2.0.9 | 未検証 |

OpenCodeのバージョンは既存テストフィクスチャを根拠とする。

Codex 0.160.0は初期検証対象として採用する。

固定バージョンは最新バージョンを意味しない。
また、実行成功までは正式な対応バージョンを意味しない。

上流更新に追従する場合は、固定値を変更する専用PRを作成し、
新旧バージョンの試験結果を比較する。

## 3. 検証対象

### 3.1 Codex

- 実際のcodex app-serverの起動
- initialize / initialized
- thread/start
- thread/resume
- turn/start
- item/agentMessage/delta
- item/commandExecution/requestApproval
- item/fileChange/requestApproval
- 承認要求への拒否応答
- turn/interrupt
- turn/completed
- 中断後の副作用非発生

承認要求はコマンド実行またはファイル変更の
いずれかが実際に発生することを必要とする。

両方の承認メソッドを個別に網羅する保証は、
初期版のテストには含めない。

### 3.2 OpenCode v1

- 実際のOpenCodeサーバー起動
- バージョン検出
- セッション作成と再取得
- 既存セッションでの継続実行
- GET /event
- message.part.delta
- permission.asked
- permission.replied
- POST /permission/{id}/reply
- POST /session/{id}/abort
- 中断後の実行状態と権限要求の消失

### 3.3 OpenCode v2

- 実際のOpenCodeサーバー起動
- バージョン検出
- セッション作成と再取得
- 既存セッションでの継続実行
- GET /api/event
- session.text.delta
- permission.asked
- permission.replied
- POST /api/session/{id}/permission/{id}/reply
- POST /api/session/{id}/interrupt
- 中断後の実行状態と権限要求の消失

## 4. 実行環境

Linux ARM64またはx86_64を対象とする。

Node.jsはmodules/fast/package.jsonのenginesを満たすこと。

テスト専用の非root OSアカウントを用意する。
通常利用中のHOME、認証情報、既存セッション、
ワークスペースをそのまま使わないこと。

テスト専用の上流認証を事前に設定する。
テストスクリプトは認証情報の発行やログインを行わない。

以下の機能はテストプロファイルで無効にする。

- 自動更新
- 未承認の外部プラグイン
- MCPサーバーの自動接続
- 不要な外部連携
- 自動承認
- 無関係なワークスペースの参照

OpenCodeでは、テスト対象のシェル操作について
明示的な承認要求が発生する権限設定を用意する。

承認要求が発生しない場合は成功と扱わない。

実モデルの利用に伴う外部通信および費用が発生し得る。
ユーザーがこれを許可した場合のみ実行する。

ネットワーク隔離が必要な環境では、
OSまたはコンテナ側で許可された推論先以外の通信を禁止する。

本スクリプト単独でOSレベルの通信隔離や
アカウント隔離を保証するものではない。

## 5. 実行手順

依存関係と固定バージョンのCLIを事前に用意する。

スクリプトは自動インストール、自動更新、
パッケージ取得を行わない。

専用OSアカウントで次の環境変数を設定する。

```bash
export DEVMOTER_CONTRACT_HOME="$HOME"
export DEVMOTER_CONTRACT_CONFIRM=isolated-test-account
export DEVMOTER_CONTRACT_NETWORK=allow
```

### 5.1 Codex

リポジトリのルートから実行する。

```bash
node modules/fast/scripts/upstream-contract.mjs codex
```

必要な場合は、専用アカウントの認証で利用可能な
モデルIDを指定する。

```bash
export DEVMOTER_CONTRACT_CODEX_MODEL='<model-id>'
```

### 5.2 OpenCode v1

固定バージョン1.19.5のCLIを使用する。

```bash
export DEVMOTER_CONTRACT_OPENCODE_MODEL='<provider>/<model>'
node modules/fast/scripts/upstream-contract.mjs opencode-v1
```

### 5.3 OpenCode v2

固定バージョン2.0.9のCLIを使用する。

```bash
export DEVMOTER_CONTRACT_OPENCODE_MODEL='<provider>/<model>'
node modules/fast/scripts/upstream-contract.mjs opencode-v2
```

バージョンごとに異なるバイナリを使用する場合は、
次の環境変数で明示的に指定できる。

- DEVMOTER_CONTRACT_CODEX_BIN
- DEVMOTER_CONTRACT_OPENCODE_BIN

指定されたバイナリはテスト専用環境の管理者が
信頼性を確認して配置すること。

## 6. 秘密情報の取り扱い

標準出力に記録する項目は次に限定する。

- ランタイムの種類
- 固定バージョン
- 契約の識別名
- PASS / FAIL
- 後処理の結果

記録しない項目:

- APIキー
- アクセストークン
- Cookie
- 認証ヘッダー
- 生のRPC応答
- 生のSSEイベント
- モデル出力
- 上流ランタイムの標準エラー
- 認証設定ファイルの内容

OpenCodeのテスト用HTTP認証情報は毎回生成する。

テストスクリプトは認証情報をGitや
フロントエンドに出力しない。

上流CLIが自身のデータディレクトリに
セッション記録を作成する可能性があるため、
専用アカウントと保存先を使用する。

## 7. 判定方法

実行成功の例:

    PASS codex@0.160.0 pinned-version
    PASS codex@0.160.0 thread-start
    PASS codex@0.160.0 streaming
    PASS codex@0.160.0 thread-resume
    PASS codex@0.160.0 approval-request-response
    PASS codex@0.160.0 interrupt
    PASS codex@0.160.0 all-contracts

上記は出力形式の例であり、実測結果ではない。

失敗の例:

    FAIL opencode-v2@2.0.9 approval-request-response

失敗時は次の原因を区別して調査する。

- 固定バージョン不一致
- 認証切れ
- モデル利用不可
- レート制限
- 承認ポリシー設定不一致
- 実モデルが期待した操作を要求しなかった
- プロトコル変更
- DevMoter側の変換処理の不整合
- 実行環境固有の障害

FAILだけを根拠に上流の互換性破壊と断定しない。

原因調査時にログを追加する場合も、
生の認証情報や上流応答を出力しないこと。

## 8. 通常CIとの分離

本テストは通常のnpm testの対象に含めない。

初期版では手動実行スクリプトを採用する。

認証情報を共有GitHub Actionsランナーへ投入しない。
無断で外部推論を実行しない。

将来的に専用の手動ワークフローを設ける場合は、
信頼済みの隔離ランナーと明示的な認証設定を必須とする。

## 9. 完了条件

- [x] 固定検証対象バージョンを文書化
- [x] 実CLIを対象とするテストコードを用意
- [x] 手動実行手順を文書化
- [x] 通常CIと分離
- [x] 生の認証情報を出力しない設計
- [ ] Codex固定バージョンで全契約成功
- [ ] OpenCode v1固定バージョンで全契約成功
- [ ] OpenCode v2固定バージョンで全契約成功
- [ ] ARM64で実行成功
- [ ] x86_64で実行成功
- [ ] typecheck / lint / build / test成功を記録

チェック済み項目は成果物の設計・コードの存在を意味する。
実ランタイムにおける動作確認を意味しない。

OpenCodeのセッション再開試験は、クライアントの再生成と
既存セッションIDでの実行継続を検証する。

OpenCodeサーバー自体の再起動をまたぐ永続性については、
本テストの初期版では保証しない。

実行プロセスの強制終了、OS障害などに備え、
試験終了後に専用環境の残存プロセスと
テストデータを確認すること。

## 10. 調査根拠

DevMoter HOME内の確認対象:

- modules/fast/ROADMAP.md
- modules/fast/package.json
- modules/fast/server/codex-bridge.mjs
- modules/fast/server/opencode-api.mjs
- modules/fast/server/opencode-adapter.mjs
- modules/fast/test/codex-bridge.test.mjs
- modules/fast/test/opencode-api-client.test.mjs
- modules/fast/test/opencode-adapter-routes.integration.test.mjs
- modules/fast/test/opencode-events.test.mjs

上流参照先:

- https://github.com/openai/codex
- https://github.com/openai/codex/releases/tag/rust-v0.160.0
- https://github.com/anomalyco/opencode
- https://github.com/anomalyco/opencode/releases/tag/v1.19.5
- https://github.com/anomalyco/opencode/releases/tag/v2.0.9
