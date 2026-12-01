# 配布物の由来・ビルド検証・リリース手順監査

監査日: 2026-12-01。対象は DevMoter HOME リポジトリと、そこからローカルで構築・起動される FAST / BASE / Agent / Security Agent です。この文書は監査記録と最小リリース手順であり、リリース承認ではありません。

## 配布形態の現状

現在、DevMoter HOME は署名済みインストーラや事前ビルド済みバイナリを公開していません。実際の配布物は Git リポジトリの `main` ブランチであり、`devmoter` コマンドは利用者のマシン上で次を行います。

1. `git fetch` で `origin/main` を取得し、ローカル変更を退避ブランチに保存する
2. lockfile から npm 依存を入れ、HOME/FAST/Agent をローカルビルドする
3. Security Agent を Rust ソースからローカルビルドする
4. BASE は必要に応じて pinned vendored engine ソースからローカルビルドする

したがって現状の最重要な信頼境界は「GitHub 上の main と git オブジェクトの真正性」「lockfile / vendored source の真正性」「ローカルビルドがそのソースだけを使うこと」です。バイナリ配布を始める場合は、この文書の「バイナリ配布を始める前の必須条件」を先に満たす必要があります。

## 確認できた防御策

| 領域 | 確認できた実装 | 評価 |
| --- | --- | --- |
| モジュール由来 | `modules/SOURCES.tsv` に module / repository / ref / full commit SHA がある。Integration QA が行の存在と 40 桁 commit を検査する | あり。ただし各 upstream の現在HEADとの差分や署名検証はしていない |
| vendored engines | `modules/base/engines/manifest.json` が full commit SHA と git tree SHA を持ち、`npm run upstream:verify` が HEAD tree と作業ツリーの完全一致を検査する。`--online` は upstream commit/tree/branch containment を確認する | 強い。開発ブランチの未リリースコミットを使っている点は `engines/UPSTREAM.md` に明示済み |
| engine build | `scripts/build/build.ts` は pinned git tree を `build/<arch>/<engine>/src` に export し、`engines/` を書き換えず、環境変数を限定し、各 binary の SHA-256 と compiler / commit / tree / smoke result を `BUILD_INFO.json` に書く | あり |
| container build | `scripts/build/Dockerfile` は `node:22-bookworm-slim` を digest pin し、`container.sh` は `--network none`・repo read-only・build 出力のみ書き込みで実行する | あり。x86_64 と QEMU ARM64 の結果は `modules/base/docs/build/verification.md` に記録済み。ARM64実機ではない |
| Security Agent | `scripts/build-security-agent.sh` は `cargo build --release --locked` を使い、rustup を入れる場合だけ SHA-256 を照合し、ビルド成果物をローカル bin に install する | あり。再現性ビルド保証や署名はない |
| npm dependencies | ルート `.npmrc` は `ignore-scripts=true` / `save-exact=true`。BASEにも `ignore-scripts=true` がある | 一部あり。FAST/Agent 側は module ローカル `.npmrc` がなく、install script 抑止は利用者環境依存になり得る |
| 更新コマンド | `scripts/devmoter-up.sh` は変更を backup branch に保存し、main へ移動して必要時だけ rebuild/restart する | 運用証跡はあるが、upstream commit の署名・tag verification はない |

## 監査上の残リスク

1. **Git refs の真正性は transport と GitHub アカウント境界に依存する。** `devmoter-up.sh` は `origin/main` の commit をそのままチェックアウトし、signed tag / signed commit / expected commit allowlist を検証しない。GitHub 側の保護やレビューは必要だが、このリポジトリ内では検証できない。
2. **再現性ビルドは保証されていない。** `SOURCE_DATE_EPOCH` と compiler/toolchain stamps はあるが、bit-for-bit reproducibility の検証結果はない。`BUILD_INFO.json` は「何から何を作ったか」の証跡であり、第三者が同一ハッシュを再計算できることの証明ではない。
3. **npm install scripts の抑止がモジュール間で一貫していない。** ルートと BASEには設定があるが、FAST/Agentの module-local install は個別 `.npmrc` がない。lockfile審査と CI 実行に依存している。
4. **upstream online verification の実行証跡は workflow 定義とローカル記録に分散している。** `modules/base/docs/build/verification.md` は GitHub Actions が課金問題で未実行だったと正直に記録している。CI成功を主張してはいけない。
5. **重複 source tree が残る。** `modules/fast/base` / `modules/fast/math-engine` は canonical tree と重複し得ることが QA inventory で warning になっている。実行使用の証拠ではないが、配布物由来を説明する際に混乱源になる。
6. **実機ARM64検証は未完。** QEMU ARM64 の記録はあるが、ARM64 hardware 上のビルド・テストではない。

## 最小リリース手順（現行のソース配布モデル）

リリースとは現状「`main` を利用者が更新してよい状態にすること」を意味する。以下をすべて満たさない限り、配布可能・検証済みと表示してはいけない。

1. `npm run check` が root で成功する
2. 変更範囲に応じて `apps/agent` / `modules/fast` / `modules/base` の typecheck, test, build が成功する
3. `node packages/integration-qa/src/cli.ts audit --root .` を実行し、blocker が 0 であることを確認する（warning は内容を PR/release notes に書く）
4. BASE engine または vendored source に触れた場合は `npm run upstream:verify`（可能なら `--online`）と対象 engine の build/smoke を実行し、`BUILD_INFO.json` と結果を確認する
5. 配布対象に含める upstream license / NOTICE が欠けていないことを確認する
6. 実機でしか確認できない項目（実ハードウェア、実アカウント、実ブラウザ、systemd 実環境）を未検証と明示する
7. `main` への直接 push ではなくレビュー済み PR を使う。自動マージや未レビュー upstream 更新をしない

## バイナリ配布を始める前の必須条件

現在未実装のため、以下は今後の gate であって完了報告ではない。

- 配布物ごとの SBOM または少なくとも dependency inventory、source commit、build command、builder environment、SHA-256 manifest を生成する
- 署名鍵の ownership、保管場所、ローテーション、失効手順を決め、release artifact 署名と検証手順を提供する
- 同一 source からの再現性ビルドを少なくとも x86_64 で検証し、差異がある場合は原因を分類する
- x86_64 / ARM64 の両方で実機または CI runner によるビルドとテスト証跡を残す
- updater が expected release metadata（version、commit、artifact hashes、signature）を検証し、不一致では installation を fail closed にする
- emergency rollback / previous release retention の手順を定義する

## 今回の結論

現行コードには、source provenance と engine build provenance について意味のある防御策（full commit/tree pin、offline/online verification、digest-pinned networkless container、BUILD_INFO、smoke test）が既に存在します。一方、release signing、reproducible binary verification、updater の expected-release verification、ARM64 実機証拠は存在しないか未検証です。したがって「配布物は検証済みで安全」とは言えません。現状は **ローカルソースビルド前提の監査済み基盤があり、バイナリ配布または正式リリース承認は未完了** と評価します。
