# HOME制御（home-control）契約（設計・承認待ち）

Refs: #362, #121, #275, #335, #341

## 1. 現行コード確認結果

- `packages/contracts/INTEGRATION.md` および `packages/contracts/test/integration-contracts.test.ts` において、`home-control` ケーパビリティは `not-integrated`（`"shared contract pending"`）として定義されている。
- 現行の `apps/home` および `@devmoter/contracts` には、`home-control` の操作一覧・権限検証契約は未実装である。
- 本ドキュメントおよび `packages/contracts/src/integration/home-control.ts` の土台実装は、承認待ちの設計仕様および最小のポリシー検証雛形を提供する。未実装機能を `available` として偽装しない。

## 2. 設計要件（#362）

1. **許可された操作一覧（Allowlist）**
   - `home-control` で許可する操作は、モジュール単位の限定的なライフサイクル・状態確認操作（`status`, `health`, `readiness`, `start`, `stop`, `restart`）に限定する。
   - 任意のシェルコマンド実行、任意のOSプロセス操作、未定義の操作名は拒否する。
2. **任意ホスト操作・暗黙の権限追加の禁止**
   - 制御対象はレジストリに登録されたローカルモジュール（loopback バインド）に限定し、任意ホスト（外部IP・FQDN・非loopbackアドレス）への操作を禁止する。
   - 呼び出し元の `principal`（通常 `service:home` または `owner-session`）に対して暗黙に権限を追加・昇格しない。
3. **認可と障害分離**
   - Security Agent の `/v1/check` による countermeasure gate 評価およびモジュール側の所有権・承認ルールを両方満たすこと。
   - 対象モジュールが停止中・未設定・到達不能であっても HOME 全体の致命的エラーとせず、`unavailable` / `not-integrated` として安全に扱う。

## 3. 実機検証・今後のゲート

- 実機での systemd / loopback 経由のモジュール起動・停止・再起動および認可拒否時の挙動は **実機未検証**。
- 本契約の有効化には Integration Core のレビューおよび対象モジュール側の実装・承認が必要（#121）。
