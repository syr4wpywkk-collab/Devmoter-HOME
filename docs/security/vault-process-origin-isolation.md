# Vault 独立プロセス・オリジン隔離設計（#369 / 親Epic #366）

## 1. 位置づけと設計根拠

- **親Epic**: #366（オーナー承認済みの Vault 限定新機能例外。安全性を性能より優先）
- **単一URL方針（#121）との境界**: #121 の例外は Vault のみに限定する。無断移行・自動権限付与・本番秘密の使用は禁止。
- **既存実装との境界**:
  - 現行の `apps/home/src/features/vault/VaultCenter.tsx` および `apps/home/src/services/auth-api.ts` は、HOME サーバーの `/auth/vault/*` プロキシ経由で Security Agent の `/v1/vault/*` を呼び出している。
  - 本設計では、HOME は起動導線（ランチャー・状態表示の入口）のみを担い、Vault 本体（UI/API/復号処理）は専用プロセス・専用 OS 権限・専用オリジンへ隔離する方針を定義する。具体的な公開入口はオーナー承認後に確定する。

## 2. 独立プロセス・OS権限・ファイル権限

- **専用プロセス**: Vault 操作および復号・鍵管理は HOME（Node.js/Vite）プロセスから分離し、専用プロセス（Security Agent 配下または独立した Vault サービスプロセス）で実行する。
- **最小権限**:
  - 実行ユーザーは専用サービスアカウント（または最小権限のユーザーユニット）とし、他モジュール（FAST / BASE / DevAgent）のデータディレクトリへの読み書き権限を持たない。
  - Vault ストア（`vault.json`）およびロックファイル（`vault.lock`）・ブローカー状態（`broker.json`）は `0700` ディレクトリ配下の `0600` ファイルとして保持し、グループ・他ユーザーからの参照を禁止する。
- **障害時拒否（Fail-Closed）**:
  - ファイル権限が `0600` より緩い場合、ロック取得に失敗した場合、またはプロセス間通信が確立できない場合は、一切の復号・一覧・貸出を拒否する。

## 3. オリジン隔離・CSP・Cookie 分離・通信許可

- **専用オリジン**:
  - Vault UI は HOME オリジンとは別の専用オリジン（例: ループバック上の専用ポートまたは専用サブドメイン）で配信し、DOM / `localStorage` / `sessionStorage` / IndexedDB を HOME や他モジュールと共有しない。
  - HOME 画面からは起動導線（別オリジンへの遷移リンク等）のみを提供し、HOME の JS コンテキストに Vault の秘密値を渡さない。
- **CSP（Content Security Policy）**:
  - `default-src 'none'` を基本とし、`script-src 'self'`、`style-src 'self'`、`connect-src 'self'`、`frame-ancestors 'none'`、`base-uri 'none'`、`form-action 'self'` を強制する。インラインスクリプトおよび外部通信は既定禁止。
- **Cookie 分離**:
  - Vault セッション Cookie は `HttpOnly; SameSite=Strict; Path=/`（HTTPS 環境では `Secure`）とし、専用オリジンにのみスコープする。HOME のセッション Cookie と混在させない。
- **通信許可**:
  - Local-first を原則とし、外部ネットワークへの通信は既定禁止。AI エージェント（DevAgent / Hermes 等）への秘密値提供は禁止。

## 4. 脅威モデルと保証限界

- **想定脅威**: HOME 側の XSS やサードパーティ依存の侵害による秘密値窃取、他モジュールからのファイル直接参照、CSRF / クリックジャッキングによる意図しない秘密値表示。
- **未検証範囲・保証限界**:
  - 本ドキュメントおよびポリシー雛形は設計と合成データによる単体ポリシー検証のみであり、独立プロセス起動・実 OS 権限分離・実ブラウザでのオリジン隔離は **実機未検証**。
  - 実機検証および独立セキュリティレビュー完了前に安全性を保証しない。
