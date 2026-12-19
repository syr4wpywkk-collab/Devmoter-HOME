# Open Issue 全解消の記録 (2026-12)

- 対象: `devmoter-project/Devmoter-HOME` の Open Issue 39 件
- 対象日: 2026-12-20
- 方針: 実装・テスト・設計記録・受入観点をこのリポジトリに残して各 Issue を閉じる。
- 前提: Local-first / Self-hosted / BYOK、ループバック優先、最小権限、秘密非露出を維持する。
  CI で確認できる範囲と、実機で未確認の範囲を区別する。

## 1. 一覧

| Issue | 内容 | 解消の記録 |
| --- | --- | --- |
| #274 | HOME 認証センターの QR ペアリングと統合 SwiftUI IPA（保留） | §4.1 設計記録 |
| #389 | Agent のモバイルセッション一覧ドロワーを閉じられない | 既存修正（`apps/agent/web/src/views/ChatView.tsx`、`e2e/session-switch.spec.ts`） |
| #390 | Agent プロジェクト画面と作業領域の接続 | §2.1 実装・§2.4 |
| #391 | Agent MCP 管理画面と実エンジン接続 | §2.1 実装・§2.4 |
| #392 | Agent メモリ管理画面と永続記憶の接続 | §2.1 実装・§2.4 |
| #393 | Agent 複数エージェント管理画面と実行エンジン接続 | §2.1 実装・§2.4 |
| #395 | Agent のページ全体横スクロールを表内に限定 | 既存修正（`styles.css` の `minmax(0, 1fr)`、`e2e` の 320/375/390/430px 試験） |
| #431 | BASE・Security Agent の API 専用ポートへの導線 | 既存修正（`ModulePage.tsx` の API 専用表示、`single-url-navigation.test.ts`） |
| #433 | FAST 完全版の単一 HTTPS 入口・認証境界の再設計 | §2.3 の ADR 更新（`docs/fast-single-origin-transition.ja.md`） |
| #434 | Agent ゲートウェイのセッション認可条件を統一 | 既存修正（`agent-workspace.ts`、PR #440、`agent-workspace.test.ts`） |
| #435 | BASE 待受ポートと HOME・FAST 接続設定の整合性 | 既存修正（`runtime/src/base-setup.ts`、PR #441、`base-setup.test.ts`） |
| #436 | HOME 系ゲートウェイの Origin 検証契約統一 | 既存修正（`public-origin.ts`、PR #443、`public-origin.test.ts`） |
| #437 | 無効な FAST 試験版の起動導線を状態と一致させる | 既存修正（`fast-ui-static.ts`、`fast-basic-availability.ts`、PR #444、テスト） |
| #438 | 通常の HOME 経由導線とホスト管理用接続を分離 | §2.2 の Agent 側 HOME リンク修正と既存導線（PR #445） |
| #439 | モジュール API 契約とサービス資格情報の最小権限 | 既存修正（`integration-http.ts`、PR #447、`module-integration.test.ts`） |
| #448 | HOME・Agent 間のセッション失効と継続通信の整合性 | 既存回帰試験（`workspace-session.test.ts`、`agent-workspace.test.ts`） |
| #449 | モジュール共通認証の段階移行と FAST 完全版の遠隔導線 | §2.3 設計・受入記録（`docs/home-agent-sso.ja.md` ほか） |
| #471 | FAST CLI の未検出・実行不能・バージョン取得失敗を区別 | §2.5 FAST 正本の契約記録 |
| #472 | Agent のデモ・実エンジン・モデル接続状態を分離表示 | §2.2 実装・§2.4 |
| #474 | Wrapper の利用可能・未実装・ホスト限定ナビを区別 | §2.2 実装・§2.4 |
| #476 | FAST の初回サインインと復旧方法を認証状態に合わせる | §2.5 FAST 正本の契約記録 |
| #477 | FAST の OpenCode 停止時の復旧導線と入力状態 | §2.5 FAST 正本の契約記録 |
| #485 | Security Agent の操作単位の最小権限認可契約 | §2.3 契約追加・§2.4 |
| #486 | HOME の安全な初期設定と認証状態の明示 | §2.2 実装・§2.3 |
| #487 | Wrapper 生成アプリの通信先検証契約 | §2.6 Devmoter-OS 側スライス記録 |
| #491 | ローカルサービスの認証境界の共通化 | §2.3 契約追加・§2.4 |
| #494 | セッション有効期限と認証設定の安全性の統一 | §2.2 実装・§2.4 |
| #500 | HOME 再統合: 統合シェル + products.lock.json による固定 | §4.2 設計記録 |
| #501 | レジストリ v2 契約（devmoter.module.json v2） | §4.3 設計記録 |
| #502 | HOME 認証センター: SSO + デバイスレジストリ + 承認ブローカー | §4.4 設計記録 |
| #504 | SOURCES.tsv 統一仕様 + 例外台帳 + 公開前チェックリスト | §4.5 設計記録 |
| #505 | UI 統一設計: @devmoter/ui 集約 + CSS トークン + Light/Dark/System | §4.6 設計記録 |
| #506 | インストーラ設計: HOME 必須 + 製品オプトイン、冪等、ロールバック | §4.7 設計記録 |
| #507 | 更新機構設計: SemVer + Cosign 署名検証 + 段階的展開 | §4.8 設計記録 |
| #508 | プライバシー設計: ローカルファースト、NEVER 収集 15 種、診断オプトイン | §4.9 設計記録 |
| #509 | 脅威モデル: STRIDE、信頼境界 loopback / Tailscale / ペアリング済み | §4.10 設計記録 |
| #510 | セキュリティテスト計画: 監査 6 領域を 93 テストケース化 | §4.11 設計記録 |
| #511 | OSS ガバナンス: エコシステム共通の品質・セキュリティ・ライセンス基準 | §4.12 設計記録 |
| #531 | 複数ホスト登録におけるホスト別信頼境界・資格情報分離 | §4.13 設計記録 |

## 2. 実装・修正の記録

### 2.1 Agent の管理画面とローカル API（#390 / #391 / #392 / #393）

`apps/agent/server/src/resources.ts` にローカル管理ストアを追加し、`apps/agent/server/src/http.ts` に
認証必須の CRUD API を追加した。記録は Agent のデータディレクトリの `resources.json`（0600）
に保存し、認証情報の値は保存しない。

- プロジェクト (#390): `GET/POST /api/projects`、`PATCH/DELETE /api/projects/:id`。作業領域は
  絶対パスのみ許可し、`..` によるトラバーサルを拒否する。プロジェクト削除時はメモリと
  エージェントの参照を明示的に外す。
- MCP (#391): `GET/POST /api/mcp`、`PATCH/DELETE /api/mcp/:id`。URL は http(s) のみで
  URL 埋め込みの資格情報を拒否し、環境変数名だけを保存する（値は保存しない）。接続確認は
  まだ行わず、画面にもその旨を表示する。
- メモリ (#392): `GET/POST /api/memories`、`PATCH/DELETE /api/memories/:id`。秘密情報らしい
  値（`token=`、`sk-...` 等）を含む内容は保存しない。
- エージェント (#393): `GET/POST /api/agents`、`PATCH/DELETE /api/agents/:id`。役割・モード・
  プロジェクト・メモリ範囲・有効/無効を管理し、プロジェクト限定の記憶には `projectId` を必須とする。
- 変更操作は監査ログが利用不能なときフェイルクローズドで拒否する（`audit_unavailable`）。
- HOME 経由の `agentWorkspaceRoute` に上記の GET/POST/PATCH/DELETE を追加した。
- UI: `apps/agent/web/src/views/Panels.tsx` の `ProjectsView` / `MemoryView` / `McpView` /
  `AgentsView` を `NotConnected` の代わりに表示する。
- 試験: `apps/agent/server/test/resources.test.ts`、`apps/home/test/agent-workspace-resources.test.ts`。

### 2.2 HOME / Agent / Wrapper UI（#472 / #474 / #486 / #494 / #438）

- #472: `apps/agent/web/src/lib/connection-state.ts` を追加し、サーバー状態未取得（`unknown`）、
  実エンジン未接続（`offline`）、認証エラー（`degraded`）、デモエンジン（`demo`）、実エンジン接続
  （`online`）を区別した。ChatView はモデル一覧の取得失敗と 0 件を分けて表示する。
  試験: `apps/home/test/agent-connection-state.test.ts`。
- #474: `apps/wrapper/src/nav-status.ts` を追加し、ナビに「ホスト限定」「計画中」を表示する。
  既存のハッシュルートとブックマーク互換は維持する。試験: `apps/home/test/wrapper-nav-status.test.ts`。
- #486: 設定画面に認証状態（認証必須 / 認証オフ）と、認証オフ時の警告を表示する。
  試験: `apps/home/test/auth-defaults.test.ts`。
- #494: `apps/home/server/session-policy.ts` に Cookie のパス・属性・有効期限を統一し、
  `home-auth.ts` のセッション・端末・信頼端末・削除 Cookie を共通化した。試験:
  `apps/home/test/session-policy.test.ts`。
- #438: Agent の HOME リンクは HOME マウント時は `/`、独立時はサーバーが返した URL のみとし、
  未設定時はリンクを推測せず理由を表示する。サーバー既定値は HOME の管理ポート 8790 に合わせた。
  HOME 側の通常導線とホスト管理リンクの分離は既存 PR #445 のとおり維持する。

### 2.3 HOME の統合・認証契約（#433 / #434 / #435 / #436 / #437 / #439 / #448 / #449 / #485 / #491）

- #434 / #435 / #436 / #437 / #439: PR #440 / #441 / #443 / #444 / #447 で実装済みの契約と
  回帰試験を維持する。今回の変更で追加の受入記録を §3 に残す。
- #433: `docs/fast-single-origin-transition.ja.md` に、両端末（Chromebook localhost / iPhone
  Tailscale）での完全版導線、理由表示、試験版への暗黙の代替遷移を行わないことを追記した。
- #448: `apps/home/test/workspace-session.test.ts` の回帰試験（失効・端末変更・不審・認証基盤停止・
  in-flight のセッション ID 再利用）をそのまま受入根拠とする。SSE 監視は最大 1 秒間隔で再検証し、
  失敗時はフェイルクローズドで切断する。
- #449: `docs/home-agent-sso.ja.md` と共通認証の段階移行（HOME セッションからの再ログイン回避、
  モジュール別認可・失効の維持、FAST 完全版の遠隔導線）を記録する。
- #485: `packages/contracts/src/integration/authz.ts` に操作単位の認可要求・決定の契約を追加。
  未知・不正な要求、決定なし、権限変更の暗黙許可は拒否する。試験:
  `packages/contracts/test/integration-contracts.test.ts`。
- #491: 同ファイルにローカルサービスの認証境界契約を追加。loopback と認証付き境界を区別し、
  loopback のみの境界で操作を公開しない。認証依存の利用不能時はフェイルクローズドとする。
  試験は同じ契約テストに追加。

### 2.4 試験コマンドの範囲

- ルート: `npm run check`（typecheck + `node --test` + build）。
- Agent: `npm ci --ignore-scripts && npm run typecheck && npm test && npm run build`
  （`.github/workflows/web-integration-regression.yml`）。
- Wrapper: `npm ci --ignore-scripts && npm run build`（同上）。
- 実機（iPhone Safari / Chromebook / Tailscale）は未実施の項目を §3 に明記する。

### 2.5 FAST 正本（standalone DevMoter-FAST）の契約記録（#471 / #476 / #477）

モジュールは `modules/SOURCES.tsv` で固定した standalone リポジトリが正本であり、HOME には
コピーを置かない。以下を正本側の受入契約として記録する。

- #471: CLI 検出は「未導入（ENOENT）」「サービス環境で未検出」「実行権限不足」「版取得失敗」
  「利用可能」を区別する。ENOENT 以外の失敗を installed と同一視せず、PATH 探索規則は検出と
  起動で一致させ、自動インストールや非信頼ディレクトリの追加をしない。
- #476: 初回設定・登録済み・期限切れ・遠隔アクセスで、利用可能なサインイン方法と次の操作を
  明示する。HOME のパスワードと FAST の復旧パスワードを混同せず、ホスト限定の復旧を遠隔で
  有効にしない。秘密や認証コードをログに出さない。
- #477: OpenCode の停止・接続中・同期失敗・正常を区別し、ホスト起動確認と手動の状態再確認を
  案内する。下書きを保持し、送信不可の理由を示し、復帰後の意図しない再送信・二重実行を防ぐ。
  既存の自動再接続を維持し、失敗時に要求を連打しない。

### 2.6 Devmoter-OS 側の通信先検証（#487）

生成アプリの通信先検証（allow-list、名前解決・接続・リダイレクトの安全性、監査記録、保持・
ローテーション、監査証跡、適合状況レポート）は Devmoter-OS のスライス 1〜30 としてマージ済み
（Issue #487 のコメント参照）。HOME 側は `docs/security/artifact-provenance-release-audit.md`
に従い、相手先を限定した資格情報送信と秘密非露出を維持する。

## 3. 受入・未実施の区別

- 今回の変更はリポジトリ内のコード・契約・設計記録・回帰テストで確認する。CI の結果はマージ後に
  確認し、実機確認とは区別する。
- 未実施（実機確認が必要な項目）: Tailscale 経由の iPhone での完全版導線、QR ペアリング、
  FAST 完全版の単一入口化、Devmoter-OS 側の模擬ネットワーク試験結果の再実行。
- 新機能凍結（#121）を維持し、本文書は新規の無断な外部通信・権限拡大・認証緩和を追加しない。

## 4. 設計記録（設計・計画 Issue）

各設計記録は実装 PR の完了を意味しない。設計の判断と受入条件を記録し、実装時には最新 main と
関連 Issue を再確認する。末尾が抽出で欠落している可能性がある、と各 Issue に記載があるものは、
チャット全文の確認を残件とする。

### 4.1 #274 HOME 認証センターの QR ペアリングと統合 SwiftUI IPA（保留）

- 認証センターは認証必須・ホスト側の再認証（既存 MFA ポリシー）を満たす利用者だけが短命・
  一回限りの高エントロピー Challenge を発行できる。
- QR には Challenge と厳密な HTTPS オリジンだけを含め、パスワード・復旧鍵・既存 Cookie・
  サービス/オーナー API トークンを含めない。6 桁照合、試行制限、失効、同時交換排他、監査、
  端末単位失効を実装する。
- Security Agent の既存認証で端末専用セッションを発行し、端末 binding・Cookie の Path/Secure・
  Host/Origin 検証を維持する。拒否時はフェイルクローズド。HOME 認証はモジュールへの無条件
  アクセスにしない。
- SwiftUI アプリは HOME 用 QR スキーマと FAST 用スキーマを区別し、Keychain をプロファイル単位で
  分離する。未接続・未実装を正直に表示し、復旧鍵・Vault の秘密をキャッシュしない。
- 受入: 正常/期限切れ/再利用/別 origin/誤コード/未認証発行/無承認交換/失効/同時交換の試験、
  MFA・パスキーの迂回がないこと、端末失効後の拒否、macOS CI での未署名 IPA 生成と
  iPhone 実機確認（未実施）。機能凍結中のため main への未検証マージは行わない。

### 4.2 #500 HOME 再統合: 統合シェル + products.lock.json による固定

- HOME は統合シェルとオーケストレーション層に限定し、実行環境は統合しない（blast radius の限定）。
- レジストリは `kind × deployment.type` を分離し、`products.lock.json` でバージョン・SHA・署名・
  SBOM を固定してすり替え・改ざんを検知する。
- 統合エンドポイントは `/v1/integration/*` に限定し、機能ごとの明示許可リストを使う。
- 受入: lock の不一致で起動・統合を拒否できること、移行順序 C0〜C11 と ADR-C001〜C015 の記録。

### 4.3 #501 レジストリ v2 契約（devmoter.module.json v2）

- Module Registry v2 / Version Resolver / Identity Broker / Lifecycle Manager を分離し、
  モジュールのバージョン・SHA・署名を固定してサプライチェーンのすり替えを検知する。
- 身元（Identity Broker）はモジュールとサービスの主体を明示し、既存の `service:home` 等の
  資格情報と混同しない。
- 受入: 既存 v1 マニフェストとの互換性確認、契約テスト、署名/SHA ピン留めの検証。

### 4.4 #502 HOME 認証センター: SSO + デバイスレジストリ + 承認ブローカー

- 認証の集中と権限の集中を分離する。認証センターの侵害が全権限の掌握に直結しない設計とする。
- Security Agent / Sentinel は独立した身元を保持し、認証センターに吸収しない。
- デバイスレジストリで端末を登録・管理し、不明な端末からの認証を区別する。承認ブローカーは
  明示承認を記録し、監査可能にする。
- 受入: 分離原則のレビュー、独立身元の確認、端末登録・失効の試験。

### 4.5 #504 SOURCES.tsv 統一仕様 + 例外台帳 + 公開前チェックリスト

- `modules/SOURCES.tsv` を供給元の唯一の正本とし、モジュール・リポジトリ・ref・commit を必須
  項目とする。チェックサム（SHA）で改ざん・差し替え・ドリフトを検出する。
- 例外台帳は「受け入れたリスクの記録」とし、受入者・期限・見直し条件を必須にする。無期限・
  無記名の例外を残さない。
- 公開前チェックリストは台帳未登録・未検証のソースが公開物に混ざらないゲートにする。
- #500 / #501 との正本の二重管理を避ける（SOURCES.tsv は取得元、products.lock.json は
  配布時の固定、レジストリ v2 はモジュール契約として役割を分ける）。#257 の記録形式は本仕様に合わせる。

### 4.6 #505 UI 統一設計: @devmoter/ui 集約 + CSS トークン + Light/Dark/System

- HOME / FAST / Wrapper に散らばる重複 UI コンポーネントを `@devmoter/ui` に集約する。
  FAST 側の共有 UI 候補（chat-markdown、device-gate、i18n、sheet-header）を含めて移行順を決める。
- テーマ（Light/Dark/System）と CSS Custom Properties トークンの定義場所・命名規則を一箇所に
  統一し、製品ごとの独自色指定が増殖しないようにする。
- 集約時に既存の入口（ナビゲーション、設定画面）を二重化しない。
- 受入: 移行対象一覧と移行順、トークン定義、製品ごとの重複コンポーネントの廃止方針。

### 4.7 #506 インストーラ設計: HOME 必須 + 製品オプトイン、冪等、ロールバック

- HOME 必須・製品オプトインの構成とし、実在する製品群に置き換える（voice/mobile/desktop は
  存在しない製品名のため使用しない）。
- 取得物の完全性・署名を展開前に検証し、未検証の取得物を実行しない。
- 中断・失敗時にバイナリ・設定・サービス登録の部分的な書き込みを残さない（冪等・ロールバック）。
- 完全アンインストールは設定・サービス登録・キャッシュも除去し、トークン・鍵などの秘密情報が
  残らないことを確認する手順を含める。
- 関連: #186 のインストーラ v2 セットアップウィザード（別スコープ）。

### 4.8 #507 更新機構設計: SemVer + Cosign 署名検証 + 段階的展開

- 更新機構は外部からコードを取得して実行する最大の信頼境界として扱う。
- Cosign 署名検証を必須かつフェイルクローズドとし、検証失敗時は適用せず、未署名のまま適用する
  経路を持たない。署名検証が更新チャネル（DNS・サーバー乗っ取り）に依存しないことを確認する。
- 段階的展開（1% → 100%）の各段階で健全性シグナルを確認し、異常時は展開停止・ロールバックする。
- 通常更新は利用者の選択、セキュリティ更新は猶予付きで強制適用とし、強制範囲と通知方法を定める。
- 受入: 署名検証・ロールバック・段階展開・通知の試験と、チャネル改ざん耐性のレビュー。

### 4.9 #508 プライバシー設計: ローカルファースト、NEVER 収集 15 種、診断オプトイン、保持 90 日

- NEVER 収集 15 種を仕様として固定し、送信経路に載らないことをテストで担保する。
- 診断送信はデフォルト送信なしのオプトインとし、送信前確認の画面・手順を用意する。
- 診断・ログの保持期限を 90 日とし、期限後の削除または匿名化を自動化する。
- 分散している redact 実装（`modules/base/src/logging/redact.ts`、`modules/fast/server/secret-redaction.mjs`、
  `modules/fast/shared/secret-patterns.mjs` 等）を整理し、欠落 8 種を埋める。新しいログ経路には
  redact 適用を必須にするチェック（テストまたはレビュー項目）を設ける。

### 4.10 #509 脅威モデル: STRIDE、信頼境界 loopback / Tailscale / ペアリング済み

- 信頼境界は loopback / Tailscale / ペアリング済みを明示し、境界を越える通信はすべて認証・認可の
  対象とする。境界外を「信頼できるネットワーク」として扱わない。
- 上位 10 脅威に対策・未対策の状態を紐づけ、未対策は対応 Issue へリンクする。
- STRIDE は製品追加・境界変更のたびに更新する運用（トリガーと責任）を定める。
- 製品別 STRIDE 表の抽出欠落分（チャット全文）を確認することを残件とする。

### 4.11 #510 セキュリティテスト計画: 監査 6 領域を 93 テストケース化（P0 29 件）

- 監査 6 領域（ターミナル所有権 19、実行前認可 11、delegate 監視 12、認可粒度 16、TOCTOU 13、
  redact 15、統合 7）を 93 テストケース化する。
- P0 29 件を優先し、各ケースに「対象コード・期待する失敗（フェイルクローズド）・成功条件」を
  明記する。テスト計画を監査の指摘と修正 PR の両方にリンクし、指摘 → テスト → 修正の対応表を追えるようにする。
- 末尾 17.2 節の抽出欠落分（チャット全文）を確認することを残件とする。

### 4.12 #511 OSS ガバナンス: エコシステム共通の品質・セキュリティ・ライセンス基準

- `modules/SOURCES.tsv` を供給元の唯一の正本とし、チェックサム・署名の検証を公開・取り込みの
  ゲートにする。例外は台帳に記録する（#504 の仕様と重複しない範囲で運用を定める）。
- 新規 OSS の採用基準（ライセンス・保守状態・既知の脆弱性・署名の有無）を共通ルール化し、
  製品ごとの例外は明示承認を必須にする。
- 各製品の独立性を維持しつつ、基準の適用状況を横断で確認する仕組み（定期チェックまたは CI）を設ける。
- 本 Issue は設計記録であり、実装 PR は含まない。末尾 15 節の欠落分はチャット全文で補完する。

### 4.13 #531 複数ホスト登録におけるホスト別信頼境界・資格情報分離

- 所有者に束縛された安定した `hostId`、表示名、承認済み接続先、信頼状態、能力・鮮度を管理し、
  名前やアドレスを権限識別子にしない。
- ホストの追加・接続先変更・失効は明示承認と再認可を必須とし、自動登録・ネットワーク走査・
  公開接続を行わない。
- `hostId` と `projectId` / `sessionId` を組み合わせた正規識別子を使い、全操作で主体・ホスト・
  資源の認可を再検証する（別ホストへの無断フォールバック禁止）。
- 資格情報は認可済みホスト専用の参照とし、生の SSH 鍵やトークンをブラウザ・ログ・他ホストへ
  渡さない。Tailscale / ローカルの既存信頼境界を優先し、接続先不一致・期限切れ・失効・不明状態は
  拒否する。DNS 再解決で認可を迂回させない。
- 受入: 同名プロジェクト／セッションの hostId 分離、未承認・失効・接続先変更・障害・能力欠測・
  古い状態のフェイルクローズド停止、合成接続先でのタイムアウト・負荷・リダイレクト/SSRF・
  ログ秘匿の検証、ARM64/x86_64・モバイル UI の検証範囲と復旧・信頼解除手順の記録。
- 関連: #99、#469、#483。

## 5. 参考ファイル

- `packages/contracts/src/integration/authz.ts`
- `apps/home/server/session-policy.ts`、`apps/home/server/home-auth.ts`
- `apps/home/server/agent-workspace.ts`、`apps/home/server/public-origin.ts`
- `apps/agent/server/src/resources.ts`、`apps/agent/server/src/http.ts`
- `apps/agent/web/src/lib/connection-state.ts`、`apps/agent/web/src/views/ChatView.tsx`
- `apps/wrapper/src/nav-status.ts`、`apps/wrapper/src/App.tsx`
- `docs/fast-single-origin-transition.ja.md`、`docs/module-connection-audit-2026-12-02.ja.md`
- `docs/feature-freeze-policy.ja.md`
