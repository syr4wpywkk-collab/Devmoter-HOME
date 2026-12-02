# Tailscale 経由で FAST 完全版を利用する

HOME と FAST を同じ DNS ホストの異なるポートに置いても Cookie は隔離されない。現行の別ホスト要件を維持する。Tailscale Serve は tailnet 内の HTTPS を使い、Funnel は使わない。

## 前提
- 同じ Chromebook/Linux ホストに、既存 HOME 用とは別の登録済み Tailscale ノード（独立した tailscaled state と socket、例: userspace networking）を用意する。既存ノードを変更しない。ノード作成・ログイン・ACL 設定は管理者の操作。新しいノードのアクセスを所有者の端末だけに制限する。
- HOME の認証 required、Security Agent 有効、明示的所有者、HOME の許可ホスト名、FAST 有効、HTTPS 証明書有効が必要。
- 専用ソケットが実際に存在し、現在のユーザーで操作できる必要がある。

## 設定
1. `devmoter fast-tailnet /absolute/path/to/fast-tailscaled.sock` は読み取り専用で別ノード・既存 Serve 設定を検証する。
2. 内容を確認して同じコマンドに `--apply` を追加すると、専用ノードにのみ private HTTPS Serve を設定し、共有 env を更新する。既存の異なるマッピングや Funnel があれば拒否する。HOME の Serve、他のルート、認証設定は変更しない。
3. `devmoter` で管理 unit を再生成する。FAST と HOME の起動を確認し、iPhone から HOME の FAST 完全版ボタンを使う。FAST の既存認証は必要。
4. 設定途中で失敗した場合、専用ノードの Serve が既に作成されている可能性がある。状態を確認して再実行できる。自動で他の設定を削除しない。

実機未検証。全モジュール SSO や新ノードの自動登録はこの変更の対象外。元の HOME ノードの追加ポートやパスを使って隔離を緩めない。

参考: https://tailscale.com/docs/reference/tailscale-cli/serve 、https://tailscale.com/docs/concepts/userspace-networking 、https://tailscale.com/docs/features/tsnet
