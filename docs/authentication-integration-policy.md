# HOME / FAST / DevAgent / Wrapper 認証統合方針

この文書は、現在の実装を壊さずに各モジュールの認証をどう解釈し、将来どこへ寄せるかを固定する。現時点で統合ログインを実装したとは扱わない。

## 用語の分離

認証には少なくとも二つの独立した水準がある。

1. **信頼境界の認証方式**（manifest の `boundary.authentication`）
   - `none`: 認証を行わない
   - `own-session`: モジュール自身が所有者向けセッションを管理する
   - `security-agent`: Security Agent が発行・検証するアカウント認証を使う
2. **個別 endpoint の認証スキーム**（integration contract の endpoint auth）
   - `none`: 公開。health/readiness/capabilities など、秘密を含まない discovery に限る
   - `owner-session`: モジュールを利用する所有者のセッション
   - `service-token`: HOME の `service:home` のようなサービス主体が使う、server-side に限定された loopback bearer credential（失効は即時だが、token 自体に expiry は埋め込まれない）
   - `module-session`: モジュール自身が発行する制御セッションや制御 token

`own-session` は境界上の方式名、`owner-session` は endpoint 上のスキーム名であり同義ではない。`module-session` は owner identity を証明しない場合がある。`agent-session` のような個別名称は新しく使わない。

## 現在の実装の解釈

- **HOME**: `DEVMOTER_HOME_AUTH=required` のとき Security Agent へサインインとセッション検証を委譲する。HOME はパスワードを保存せず、結果のセッションを HttpOnly / SameSite=Strict cookie で保持する。`off` のままでは owner identity が確立しない。
- **FAST**: Auth v2 の owner registry/session store を自前で持つ。GitHub/Microsoft/passkey/local recovery は単一ホスト所有者の credential であり、HOME や Security Agent のセッションとは別物である。Basic auth は既存 CLI/API client との後方互換用である。
- **DevAgent**: ブラウザ制御面は `~/.devmoter/agent/access-token` によるローカル bootstrap と `dm_agent_session` cookie を使う。これは account system ではなく、endpoint 水準では `module-session` と表記する。Hermes/provider/Security Agent token は server-side に留める。
- **Wrapper control UI**: loopback bind、Host pinning、same-origin check、プロセスごとの CSRF token による防御である。これは owner identity を確立しない。`module-session` または transport hardening として扱い、`owner-session` と呼ばない。
- **HOME → module integration API**: HOME が module の保護された operational summary 等を読む場合は Security Agent が検証する `service-token`（principal: `service:home`）を使う。保護 endpoint は service token 基盤が使えない場合 fail closed でなければならない。

## 方針

1. **Security Agent を唯一の account/owner identity 基盤に寄せる**。ただし現在の FAST Auth v2 と DevAgent の module-local control session を、この方針整理だけで置き換えない。
2. **session の自動共有・相互変換をしない**。HOME は FAST/DevAgent/Wrapper の cookie、access token、recovery secret を保存・代理送信・フロントエンドへ露出しない。
3. **browser owner identity と machine-local control authorization を区別する**。loopback、Host header、same-origin、CSRF token は補助防御であり、owner account とは別に表記する。
4. **service-to-service 読み取りと owner 操作を分ける**。HOME が状態を読む経路は `service-token`、人間が module UI を操作する経路はその module の owner/module session のままとする。保護された読み取りは認証設定不備時に fail closed とし、空・ゼロ・正常として表示しない。
5. **owner-session の意味を将来統一する**。Security Agent が owner identity を検証できるようになった endpoint だけを `owner-session` とし、単なる module-local login は `module-session` とする。FAST Auth v2 は現在 `own-session` 境界を持つ owner registry だが、Security Agent identity へ移行するまでは自動統合しない。
6. **後方互換を壊さない**。FAST Basic auth、DevAgent access token、Wrapper control token は既存 UI/CLI を守るために残す。追加する場合も従来 token を静かに無効化しない。
7. **秘密情報は server-side に留める**。service token file は restrictive permission で保持し、API/ログ/manifest/frontend へ値を出さない。token の存在や検証可否だけを truthfully に報告する。

## 現在修正済みの不整合

- `apps/agent/devmoter.module.json` の legacy metadata `agent-session` を contract 語彙の `module-session` に修正した。
- `docs/qa/integration-qa-plan.md` の BASE 例 port を Wrapper の既定 8791 ではなく BASE の既定 8796 に修正した。
- Wrapper は integration contract v1 の health/readiness/capabilities を unauthenticated discovery として公開し、summary/apps は `service:home` の service-token で保護する。control UI の CSRF token はこの service-token とは別物である。
- Wrapper activation 後も `packages/contracts/INTEGRATION.md` と `packages/security-contracts/contracts.json` が「Wrapper は inactive」と説明していた不整合を修正し、Wrapper の owner-granted broker lease を least-privilege profile に反映した。
- service token を「短期 token」と呼ぶ説明をやめ、expiry を埋め込まず revocation/countermeasure 変更を次回検証で反映する contract 表現に合わせた。

## 将来の移行条件

統合ログインを実装する場合は、少なくとも次を満たしてから行う。

1. Security Agent が owner session を発行し、module がその検証だけで owner identity を確立できる API を持つ。
2. module ごとの権限差（project 操作、agent run 操作、生成アプリ操作）を identity とは別に authorization policy として表現できる。
3. 旧 FAST session、DevAgent module session、Wrapper control token の移行・失効・監査がユーザーに分かる。
4. Security Agent 停止時に module が誤って公開状態へ倒れず、明示的に unavailable/degraded となる。

これらが揃うまで、HOME は認証状態の表示と統合 API 認証の正確な表現に留める。
