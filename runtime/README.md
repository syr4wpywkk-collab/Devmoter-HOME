# DevMoter Runtime / CLI

`runtime/` は DevMoter 製品群のローカル実行管理を担当する。HOME サーバ本体は read-only のまま保ち、process control は CLI と systemd user unit に閉じ込める。

## 設計原則

- **ソースは統合、実行は分離**: HOME、Security Agent、FAST、BASE、Hermes、DevMoter Agent は独立した systemd user unit。FAST だけは backend 子プロセスを持つため `KillMode=control-group`。
- **非特権**: すべて systemd `--user` で動かし、HOME や module を root/system service にしない。
- **管理対象だけを操作**: CLI は `devmoter-*.service` の managed set だけを start/stop/restart する。ポートを占有する管理外プロセスを kill/stop しない。
- **設定は非 secret**: `~/.config/devmoter-home/env` は shell として実行せず `KEY=value` として読む。token/password/private key などはこのファイルに置かず、module 固有の owner-only file を使う。
- **後方互換**: 引数なしの `devmoter` は従来どおり update/build/restart。`logs`、`security`、`recovery`、unit 名、既存 env var、既定ポートは維持する。

## CLI

```sh
devmoter start [all|modules|home|security|fast|base|agent]
devmoter stop [同じ選択]
devmoter restart [同じ選択]
devmoter status [--json]
devmoter doctor [--json]
devmoter resources [--json]
devmoter config print|validate|path
```

`agent` は Hermes engine と Agent control plane の両方を選ぶ。起動・再起動は依存順、停止は逆順になる。旧来の生の systemd 出力が必要な場合は `devmoter status --raw`。

## 起動順序

共有 registry の dependency graph に合わせ、次の順で操作する。

1. Security Agent
2. BASE
3. FAST（BASE の optional `rest-api`、Security Agent の optional capability を利用し得るため）
4. Hermes engine
5. DevMoter Agent control plane
6. HOME

systemd unit でも `Wants`/`After` による weak ordering を張るが `Requires` は使わない。FAST/BASE/Agent の Security Agent 依存は optional であり、Security Agent の失敗で HOME や module 全体を落とさないためである。`runtime/test/model-runtime.test.ts` が `dependencyOrder(catalogModules)` とこの順序の対応を固定する。

## 統一設定

`~/.config/devmoter-home/env` が operator-facing の非 secret runtime 設定である。install-time の unit render と runtime CLI が同じ値を読む。認識する orchestration key:

- `DEVMOTER_HOME_HOST` / `DEVMOTER_HOME_PORT` / `DEVMOTER_HOME_AUTH` / `DEVMOTER_HOME_ALLOWED_HOSTS`
- `DEVMOTER_SECURITY_AGENT` / `DEVMOTER_SECURITY_PORT`
- `DEVMOTER_BOOT_AUTOSTART`
- `DEVMOTER_HOME_MODULES`
- `DEVMOTER_FAST_PORT` / `OPENCODE_PORT`
- `DEVMOTER_BASE_PORT`
- `DEVMOTER_AGENT_PORT` / `DEVMOTER_HERMES_PORT`

ファイル内の値は process environment より優先する。これにより unit に焼いた値、HOME が `EnvironmentFile` で読む値、CLI の port preflight が drift しにくい。env file はコメントアウトされた雛形として生成され、0600 で作られるが、権限に依存せず secret を置かないこと。

`OPENCODE_PORT` は FAST の内部 backend port だが、FAST public port と同じく host-wide に一意である必要があるため統一 port validation に含める。

## ポート競合と異常検知

- 起動・再起動前に `ss -Hltnp` で configured port を検査する。
- listener の pid から `/proc/<pid>/cgroup` を読み、managed unit なら所有扱い、旧 `devmoter-fast.service` は updater の既存移行対象として warning、それ以外は error にする。CLI は foreign process を停止しない。
- 設定ファイル内の重複 port は render/start 前に error。
- `status` は systemd `failed`、`Result`、`ExecMainStatus`、`NRestarts` を表示し、active なのに health endpoint が timeout/error/unreachable のサービスを `unhealthy` として異常扱いする。
- clean exit と operator による `systemctl stop` は systemd 情報だけでは区別できない。exit status/result が異常なものだけを failure と判定し、通常の inactive は `stopped` とする。

## systemd と非 systemd 環境

systemd user manager が利用できる環境では unit install/update は引数なしの `devmoter` が行い、runtime CLI は install 済み managed unit を制御する。template の上書きは従来どおり managed banner がある unit に限る。

managed unit は `Restart=always` と `WantedBy=default.target` を使う。プロセスが異常終了した場合だけでなく、予期しない clean exit の場合も systemd が再起動する。一方、operator が明示した `systemctl --user stop` / `devmoter stop` は再起動されない。boot 後ログイン前から user service を起動するには systemd user manager の lingering が必要なため、install/update は `loginctl enable-linger <user>` を best-effort で実行する。これは host 永続設定なので、`DEVMOTER_BOOT_AUTOSTART=off` でこの管理と doctor 検査を無効化できる。ただし off は既に有効化された lingering や unit enablement を取り消さない。`devmoter doctor` は unit enablement と lingering の両方を検査し、未設定なら修復コマンドを表示する。

`systemctl --user` に接続できない環境（container、CI、SSH session の bus 不在など）では、runtime CLI の `config`/`doctor --preflight`/resources のうち systemd 非依存部分は利用できるが、service start/stop/status は実行できない。本番の long-running process supervisor として shell 内に自前 daemon を複製すると障害分離と再起動 semantics が systemd と drift するため、今回は非 systemd fallback executor を導入しない。これは未解決事項として残す。

## CPU・メモリ・ストレージ

`devmoter resources` は host の architecture、Node version、MemAvailable、checkout が置かれた filesystem の空き容量、各 managed unit の `MemoryCurrent`/`CPUUsageNSec`/`NRestarts` を表示する。module source tree size は runtime memory ではないため混ぜない。

調査時点の checkout 概算（x86_64、4 CPU、RAM 7.9GB、空き disk 103GB）:

- `modules/fast` 約 648MB
- `modules/base` 約 613MB（うち vendored engines が大部分）
- `modules/devagent` 約 324MB
- `modules/security-agent` 約 104MB
- Hermes runtime setup は module docs 上およそ 2.3GB・3GB free を要求

`modules/fast` 配下に `modules/base/engines` とほぼ同規模の tree が見える。重複排除は module owner の領域なので今回は削除しない。

## ARM64 / x86_64

Runtime CLI と shell は architecture-neutral で、Node >=22.18 と Linux systemd user に依存する。`doctor` は x64/arm64 以外を error にする。Security Agent の Rust installer と BASE engine packaging は既存実装が arch を扱う。runtime 側では x86-only の前提を追加しない。ARM64 実機検証はこの作業環境では未実施。

## 共有契約への要求事項

`integration/modules-core` の manifest/registry は dependency validation と `dependencyOrder` を提供しており、runtime ordering の source of truth として使える。一方、port、systemd unit、CLI 操作名は platform-specific なため module contract に直接入れるべきではない。将来の additive contract として、runtime-neutral な `public health endpoint` と `internal component boundary` の明示を統合基盤へ提案する。現行は `runtime/src/model.ts` の runtime-owned mapping を registry order test で検証している。
