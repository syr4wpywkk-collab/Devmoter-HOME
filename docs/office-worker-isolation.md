# Office ワーカー分離設計（Worker Isolation）

関連 Issue: #126, #127, #128, #130

Office の重い処理・非信頼ドキュメント処理をメインサーバーから分離する2つの仕組みをまとめる。

## 1. 子プロセス・タスクランナー（#126, #127, #128）

### 概要

Office 機能における CPU・メモリ負荷の高い処理および非信頼ドキュメント処理（XLSX 数式再計算、PDF 解析・生成・ページ操作）をメインサーバーのイベントループから分離するため、短命な子プロセス境界（`child_process.fork`）で実行する。

### アーキテクチャ

- `modules/fast/server/office/office-task.mjs`
  - `runOfficeTask(task, payload, options)` を提供し、タスクごとに `office-task-child.mjs` を `fork` する。
  - **環境変数サニタイズ**: `NODE_ENV`, `LANG`, `LC_ALL`, `TZ` のみを子プロセスに引き継ぎ、親プロセスのシークレットや認証情報を遮断する。
  - **メモリ上限**: `--max-old-space-size`（デフォルト `256` MB）を子プロセスに付与する。
  - **タイムアウト・キャンセル**: `timeoutMs`（デフォルト `15000` ms）および `AbortSignal` による強制終了（`SIGTERM` → `SIGKILL`）をサポートする。
- `modules/fast/server/office/office-task-child.mjs`
  - 子プロセスのエントリポイント。
  - **ネットワーク遮断契約**: `globalThis.fetch` を無効化し、ワーカー内からの外部通信を禁止する（`OFFICE_WORKER_NETWORK_DISABLED`）。
  - IPC 経由で単一タスク（`calc:recalc`, `pdf:parse`, `pdf:build`, `pdf:apply`）を実行し、結果を返却して終了する。

### 各モジュールへの適用

- `modules/fast/server/office/calc.mjs`
  - 既存の計算ロジックを `recalcWorkbookInProcess` として維持し、`recalcWorkbook(workbook, options)` はデフォルトで `runOfficeTask("calc:recalc", ...)` を経由して子プロセスで実行する（`options.inProcess` でインプロセス実行も選択可能）。
  - キャンセル・タイムアウト・ワーカークラッシュ時は `unavailable` ステータスを返却し、安全に失敗する（fail closed）。
- `modules/fast/server/office/pdf-model.mjs`
  - `parsePdfInProcess`, `buildPdfInProcess`, `applyPdfOpInProcess` を分離し、`parsePdf`, `buildPdf`, `applyPdfOp` はデフォルトで `runOfficeTask` 経由で子プロセス実行する。
  - キャンセル時は `499`、タイムアウト時は `504` の構造化エラーを送出する。

## 2. ワーカー監督モジュール（#130）

### Overview

Office document parsing and conversion (`docx`, `xlsx`, `pptx`, `pdf`) are executed under a dedicated worker supervisor (`modules/fast/server/office/worker-supervisor.mjs`) so that malformed inputs, resource exhaustion, or parser crashes cannot take down the main server process.

### Isolation Boundaries

- **Filesystem**: Workers receive only the in-memory document bytes (or a scoped temporary directory when required). No arbitrary filesystem read/write access is granted.
- **Network**: Outbound network access is disabled by default for parsing workers; no environment credentials or proxy tokens are inherited (`env: {}`).
- **Process / Thread**: Tasks run in isolated worker contexts with explicit resource bounds.

### Resource Limits

- **Timeout**: Default `10,000 ms` per parse/conversion task. Exceeding the timeout terminates the worker and rejects the request fail-closed.
- **Memory**: Bounded via V8 `resourceLimits` (`maxOldGenerationSizeMb`, `maxYoungGenerationSizeMb`).
- **Concurrency**: Bounded by `maxConcurrent` (default `4`) and `maxQueue` (default `16`). Requests exceeding capacity are rejected with a 503-equivalent error rather than queuing unboundedly.
- **CPU**: Bounded by timeout and concurrency cap; runaway loops are terminated on timeout.

### Crash & Shutdown Handling

- Unexpected worker exits or uncaught errors are caught by the supervisor, logged without leaking document contents, and reported as a safe failure to the caller while the main server continues operating.
- `shutdown()` terminates all active workers and rejects pending queued tasks.
- If worker isolation cannot be initialized (e.g., unsupported runtime or invalid configuration), the supervisor fails closed and rejects tasks rather than falling back to unisolated execution.

### ARM64 Compatibility

- Uses standard Node.js `worker_threads` / `child_process` APIs without native x86-only binaries, ensuring identical behavior on `linux/arm64` and `linux/x64`.
