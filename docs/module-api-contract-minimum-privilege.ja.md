# モジュール統合APIと最小権限の監査・設計

基準: `df6eff67577e2989d47223e7438447a00aa38d8d` / 2026-12-02 / #439
関連: #243 #392 #435。静的調査のみ。機能凍結 #121 を維持。

## 1. 宣言済みの契約

下表は各 devmoter.module.json の宣言を整理したもの。HTTP応答の実測ではない。H/R/C/S は health/readiness/capabilities/summary。

| モジュール | H/R | C | S | 備考 |
| --- | --- | --- | --- | --- |
| FAST | 認証なし | HOMEサービストークン | HOMEサービストークン | 既存委任チャットは別の認可契約 |
| Security Agent | 認証なし | HOMEサービストークン | HOMEサービストークン | 認証・Vault等の操作は別の認可契約 |
| Wrapper | 認証なし | 認証なし | HOMEサービストークン | HOME画面中継と生成操作は別契約 |
| BASE | 認証なし | 認証なし | 未宣言 | データAPIのキー認証とは別 |
| Agent (devagent) | 認証なし | 認証なし | 未宣言 | 既存 /api/home/summary はモジュール固有の暫定API |

packages/contracts/INTEGRATION.md により H/R/C はサービスの必須宣言、Sとeventsは任意。未宣言を接続失敗・稼働停止と同一視しない。

## 2. 既存集約の扱い

HOMEは宣言された操作のみを計画し、読み取り・認証方式・loopback・応答上限・スキーマ・モジュールIDを確認する。既存のレガシー表示を保ち、未報告の情報を推測しない。Agentの暫定サマリーは既存認証と形式を維持し、canonical summaryへ暗黙に変換しない。BASEの運用サマリーは未宣言と表示する。新APIの追加は別途承認後。

| 結果 | 表示と対処 |
| --- | --- |
| 宣言なし | 未宣言。仕様として扱う |
| 接続設定なし | 設定不足。起動状態とは区別 |
| 401/403 | 認証・認可を確認。成功扱いしない |
| タイムアウト等 | 取得不能・再確認 |
| スキーマ/ID不整合 | 不正応答。内容を使用しない |
| 正常 | 検証済み応答の範囲だけ表示 |

## 3. FASTからBASEへの認証

runtime/src/base-setup.ts は FAST 履歴専用の既存APIキーを作成または再利用する。ただしBASEの現行キーに操作別・データ別スコープはない。専用キーによる識別と最小権限は別である。

将来の設計では実際の履歴操作を棚卸しし、主体、対象データ、読み取り・更新、管理操作の境界を明文化する。既存キーを暗黙に新しい権限へ昇格させない。移行中も認証を必須とし、既存データやキーを自動破棄しない。新たな細粒度の認可機能は承認後に別PRで設計・実装する。

## 4. 受入試験

- マニフェストの宣言と実際のHTTP応答、バージョン、認証要件の照合。
- 未設定、未宣言、認可拒否、通信停止、異常応答、応答上限の試験。
- 権限モデル変更を行う場合は主体別・操作別・データ別の許可と拒否、失効と再発行、既存データ・監査の保存。
- サービス資格情報をブラウザ、ログ、Gitに出さない。運用時の調査資料にも実値を含めない。
- Chromebook / Tailscale上の既存履歴と管理表示、停止・復旧の実測。

## 5. 根拠ファイル

- packages/contracts/INTEGRATION.md
- apps/home/server/integration-http.ts、module-integration.ts
- apps/agent/server/src/http.ts
- modules/{fast,base,security-agent,wrapper}/devmoter.module.json
- apps/agent/devmoter.module.json
- modules/base/src/auth/keys.ts、config.ts
- runtime/src/base-setup.ts

現行契約の調査と将来設計のみ。実機応答の照合、権限移行、回帰試験、サマリー追加は未実施。#439 を完了扱いしない。


## 実装追記
HOME のサービス資格情報を付与する前に対象モジュールと接続先オリジンの一致を検証し、不一致を拒否する。回帰試験を追加。BASE のデータ操作別キー移行・新規サマリー API・実機受入は未完了。
