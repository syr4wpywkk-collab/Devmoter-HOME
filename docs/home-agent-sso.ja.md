# HOME → Agent 共通認証・第2段階（明示的 opt-in）

既存 Security Agent を本人確認の権威とする。BASE は既存データサービスのままにし、パスワードや MFA の移行はこの段階では行わない。HOME で検証済みの明示的な所有者だけを Agent の既存 UI 操作へ委任する。Agent は専用の service:home-agent-gateway 資格情報を Security Agent に毎リクエスト照会する。通常の service:home や Agent 自身の資格情報を代用しない。直接 Agent に接続する既存ログインは変更しない。

## 有効化（管理者の明示設定・ローカル運用のみ）
- HOME のサービス環境に DEVMOTER_HOME_AGENT_SSO=1、既存の所有者名 DEVMOTER_SECURITY_AGENT_SIGN_IN_USER、DEVMOTER_HOME_AGENT_SSO_TOKEN_FILE（専用サービス資格情報の 0600 ファイル）を設定。
- Security Agent の既存 service issue 機能で service:home-agent-gateway 専用の非 sign-in 資格情報を管理者が発行し、ファイルに安全に保存する。通常の HOME/Agent/owner トークンは転用しない。秘密を端末画面・ログ・Git に出さない。
- Agent のサービス環境に DEVMOTER_AGENT_HOME_SSO=1 を設定。Security Agent 接続と loopback 待受が必要。両サービスの再起動後に確認する。設定がない場合は現行動作を保持する。インストーラーによる自動発行・設定は未実装。
- HOME 経由のログアウトは HOME のログアウト処理へ委任する。新規操作は失効後拒否される。進行中の SSE / 実行の即時遮断と全モジュールへの失効伝播は #448 で追跡する。

## 受け入れ
未ログイン・別所有者・端末不一致・期限切れ・失効・欠損ファイル・Security Agent 拒否時には失敗する。ブラウザから任意の委任ヘッダーを転送しない。Agent 側で専用 principal を再確認し、通常の資格情報との混在を拒否する。既存のツール承認・外部通信・予算・実行制御を変更しない。実機検証は未実施。FAST、Wrapper 独立入口、BASE の認証連携はこの段階の対象外。


## インストーラー連携
共有設定で DEVMOTER_HOME_AGENT_SSO=1 を明示した場合のみ、管理スクリプトが専用の非 sign-in サービス資格情報を発行・再利用し、両サービスの環境を設定する。Agent・Security Agent・HOME認証・明示的な所有者を必須とする。既定OFF。既存ファイルを手動変更して設定を切り替える場合は管理サービスを再構成する。無効化時は専用資格情報を管理者が失効させる。自動失効は未実装。

HOME 経由の Agent / FAST Basic / Wrapper は応答返却前に HOME セッションを再検証し、Agent / FAST Basic の継続通信は1秒間隔（認証照会時間は別途）で受動再検証する。完全な即時失効・実行中タスクの停止・独立入口への失効伝播は未実装。実機は未検証。


## 継続通信のトークン更新とBASE
Security Agentの所有者APIに内部専用のセッション継続照会を追加。検証済みのセッションID・利用者・端末に対して現在の状態を再確認し、古いブラウザトークンを再送しない。新規要求は必ず通常のCookie認証から始める。照会はセッションを更新せず、資格情報を発行しない。Security Agentも同時に更新する必要がある。BASEの厳格な読み取り拒否は共有設定 DEVMOTER_BASE_REQUIRE_SECURITY_READS=1 で明示的に有効化できる。人のSSOをBASEのDB操作へ付与するものではない。


## Agent実行の継続認可
HOME委任リクエストは専用サービス資格情報に加え、検証済み親セッションのID・ユーザー・端末を内部通信で送る。Agent自身がSecurity Agentで親を再検証し、実行中も1秒間隔（照会時間別途）と承認等の前に再検証する。失効時はエンジンへ停止要求を出す。親セッションや資格情報を永続化せず、再起動から回復した委任実行は停止要求する。エンジン側停止が確認できない場合は失敗として表示する。これは既存実行の全副作用を取り消す保証ではなく、独立ログインやFASTの全実行は対象外。実機未検証。
