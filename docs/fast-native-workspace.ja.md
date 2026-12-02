# FAST 完全版への接続

HOME の簡易 Codex 画面と FAST の既存完全版は別の実行経路です。
本変更は既存完全版へのリンクを優先するもので、同一オリジンへの全機能プロキシを実装するものではありません。

## ローカル利用

FAST が稼働中で HOME をループバックから開いた場合、既存の FAST のループバック URL を使用します。

## 遠隔利用（管理者による明示設定）

- FAST をループバック待受のまま維持します。
- HOME とは異なるホスト名を持つ、管理者管理下のプライベート HTTPS リバースプロキシを用意します。ポートだけを変えても Cookie は分離されないため不可です。公開 Funnel は不要です。
- プロキシは FAST の HTTP と WebSocket を扱い、正規の Host と HTTPS オリジンに対応させます。FAST の既存認証・端末登録・操作承認は無効化しません。
- HOME の env の明示設定をインストーラーが検査し、FAST の DEVMOTER_PUBLIC_ORIGIN に反映します。別ホスト名の完全版と HOME 簡易版は同時に有効化できません。既存の許可ホスト設定は必要に応じて管理者が検査します。
- HOME の env に以下を設定し、`devmoter` を実行してユニットを更新します（ホスト名とアカウントは実際の値を指定）。

```ini
DEVMOTER_HOME_AUTH=required
DEVMOTER_HOME_ALLOWED_HOSTS=home.example.net
DEVMOTER_HOME_FAST_UI_EXPERIMENTAL=0
DEVMOTER_HOME_FAST_FULL_URL=https://fast.example.net
DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=devmoter
```

既存の HOME 許可ホストは維持してください。上記は例であり、そのまま上書きする設定ではありません。
以前手動で FAST の systemd ドロップインに DEVMOTER_PUBLIC_ORIGIN を設定した場合、生成ユニットより優先されることがあります。内容を確認し、当該設定のみ整合させてください。既存のドロップインを自動削除しません。
簡易版を使い続ける場合は FULL_URL を未設定にして、既存の FAST_UI_EXPERIMENTAL=1 と FAST_UI_ORIGIN を使うと、同じオリジンが FAST に自動反映されます。

この設定は URL の表示・画面遷移と FAST の既存オリジン検査の設定を変更します。自動的なプロキシ作成、外部へのアクセス、資格情報の転送、セッション共有はありません。
専用接続先がない場合は FAST 管理画面から従来の試験版を選べます。
遠隔完全版の実機接続と機能別動作検証は別途必要です。
