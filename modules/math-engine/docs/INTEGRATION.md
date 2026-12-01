# Math Engine integration inventory

Status: module-owned integration contract and inventory for
`modules/math-engine`. Audience: HOME integration, FAST/Office, DevAgent,
and the integration-foundation track. This document describes what exists
today; it does **not** define a cross-module permissioned invocation API.

## 1. Product shape and trust boundary

Math Engine is a **library**, not a service. It has no listener, no network
client, no secret store, no telemetry, and no independent runtime process in
normal integration. Callers embed it in their own process boundary:

- native Rust callers embed `calc-core` + `calc-functions`;
- local tools/tests embed or spawn `calc-cli`;
- browser/TypeScript callers embed the `calc-wasm` WebAssembly artifact.

The root `devmoter.module.json` declares the same boundary using integration
contract v1: `kind: "library"`, `process: "library"`, `inbound: "none"`,
`egress: "none"`, `authentication: ["none"]`, `secrets: ["none"]`, and
`telemetry: "disabled"`.

Formula evaluation is deterministic computation except for explicitly
volatile worksheet functions. Results must come from the evaluator. Hosts and
AI agents must not replace errors, uncertain results, or unavailable data with
inferred/plausible values.

## 2. Implemented calculation inventory

The standard registry currently contains **501 worksheet functions**.
Machine-readable inventories are available through:

- `calc-cli functions` — one function name per line;
- WASM `functionNames()` — sorted function-name array;
- Rust `calc_functions::registered_names()`.

Implementation categories are aggregate, logical, math, lookup, text,
datetime, statistics, array, functional, engineering, financial,
compatibility, database, and information. Per-function semantics and open
compatibility questions are documented in `docs/functions/*.md`; the canonical
verification corpus is 34 golden fixture files split disjointly between
`tests/fixtures/` (24 files) and `crates/calc-functions/tests/fixtures/`
(10 files).

Important non-faked behavior:

- `STOCKHISTORY` is an offline `#N/A` stub; the engine does not fabricate
  market data or access the network.
- `HYPERLINK` returns display text and performs no navigation.
- Unknown names/functions are `#NAME?`; unsupported Excel behavior is either
  a documented spreadsheet error or a `specOpen` fixture, never an AI guess.

Volatile/dynamic names registered as volatile are `RAND`, `RANDARRAY`,
`RANDBETWEEN`, `TODAY`, `NOW`, `INDIRECT`, and `OFFSET`. Random values are
stable across repeated reads until an input changes or recalculation is
explicitly requested. Hosts can inject a seed/clock for reproducible tests.

## 3. Public interfaces

### 3.1 Rust library

Primary types:

- `calc_core::CalcEngine` — workbook state, dependency graph, differential
  recalculation, spill handling, resource controls;
- `calc_core::CellInput` — typed value or formula input;
- `calc_core::Value` — blank/number/text/boolean/error/array/lambda/reference
  internal value model;
- `calc_functions::default_registry()` — standard 501-function registry.

Typical host flow:

1. create `CalcEngine::new()`;
2. install `calc_functions::default_registry()`;
3. create/select sheets;
4. write cells with `set_cell` or remove them with `clear_cell`;
5. read with `get_value`, or evaluate scratch formulas with `eval_formula`;
6. use `recalculate()` when the host wants an explicit recalculation report.

Resource configuration is host-controlled:

- `set_max_eval_steps` (default 1,000,000);
- `set_evaluation_timeout` (default 10 seconds; `None` disables only the
  wall-clock deadline, not the step budget);
- `set_cancellation_token` for cooperative cancellation;
- `set_monotonic_clock` on platforms without a usable ambient monotonic clock.

Timeout, cancellation, and exhaustion of the step budget are fatal evaluation
errors for that recalculation. They are intentionally distinct from ordinary
spreadsheet cell errors such as `#NUM!` or `#VALUE!`.

### 3.2 WASM interface

`calc-wasm` exposes `WasmWorkbook` with JSON-compatible values:
`{kind:"blank"}`, `{kind:"number",value}`, `{kind:"text",value}`,
`{kind:"boolean",value}`, `{kind:"error",code}`, or row-major
`{kind:"array",rows,cols,values}`. Errors are returned as structured values;
they are not exceptions.

Methods:

- constructor creates one `Sheet1` with the standard registry;
- `addSheet`, `sheetNames`;
- `setCell` for UI-typed input (`=formula`, `'text`, numbers, booleans,
  percent text, empty string clears);
- `setCellValue` for typed number/text/boolean/null input; non-finite numbers
  are rejected;
- `clearCell`, `getValue`, `evalFormula`, `isDirty`;
- `recalculate()` returning `{evaluated, cycleCells, steps}`;
- `setEvaluationTimeoutMs`, `clearEvaluationTimeout`, `setMaxEvalSteps`;
- `setRngSeed` for reproducible volatile functions;
- module-level `functionNames()` and `engineName()`.

The synchronous WASM evaluator can block the embedding JS event loop. Hosts
with interactive UI should isolate calculation in a worker and enforce their
own responsiveness policy in addition to the engine deadline.

### 3.3 CLI interface

`calc-cli` is a local development/integration binary:

- `calc-cli eval <FORMULA>` — human-readable single-formula evaluation;
- `calc-cli functions` — function inventory;
- `calc-cli batch` — structured JSON request on stdin, structured JSON response.

Batch schema version 1 is module-local and transport-neutral. It is not the
cross-module permissioned invocation envelope required from the integration
foundation. A request has:

```json
{
  "schemaVersion": 1,
  "seed": 42,
  "timeoutMs": 1000,
  "maxSteps": 100000,
  "sheets": ["Sheet1", "Data"],
  "cells": [
    {"sheet": "Data", "address": "A1", "value": {"kind": "number", "value": 2}},
    {"sheet": "Sheet1", "address": "A2", "input": "=Data!A1*3"}
  ],
  "evaluate": [
    {"sheet": "Sheet1", "formula": "=A2+1"}
  ]
}
```

Rules:

- `schemaVersion` must be 1; unknown fields are rejected;
- stdin payload limit: 1 MiB;
- at most 64 sheets, 10,000 cell operations, and 1,000 evaluations;
- each cell operation has exactly one of typed `input` or scalar `value`;
- batch cell input values may be blank/number/text/boolean only; numbers must
  be finite; arrays and errors are result shapes, not input literals;
- `seed`, `timeoutMs`, and `maxSteps` are optional; timeout/maxSteps must be
  positive when present;
- malformed requests fail the whole batch with `invalid-request`;
- spreadsheet errors are successful structured values (`{kind:"error"}`);
- parse/workbook/fatal engine failures are per-evaluation structured errors;
  after a fatal engine error later evaluations are marked `not-run`.

The batch is ephemeral: it does not persist workbook state, execute external
code, read files, access the network, or carry authentication/authorization
claims.

## 4. Numeric precision, rounding, and overflow

- Numeric calculation uses finite IEEE-754 binary64 (`f64`) values.
- Formula arithmetic normalizes non-finite overflow results to `#NUM!` (or
  the more specific `#DIV/0!` for division by zero); infinity/NaN are not
  exposed as cell numbers.
- General-format text conversion and numeric comparison use Excel-like
  15-significant-digit semantics. Thus `0.1+0.2 = 0.3` compares true while
  distinct values beyond that precision remain distinct.
- `ROUND` rounds the decimal representation half away from zero, avoiding
  naive binary rounding artifacts such as `ROUND(1.005,2)`.
- Typed numeric input accepts signs, decimal/exponent notation, validated
  comma grouping, leading `$`, and repeated trailing `%`. Overflowing numeric
  text typed into a cell remains text rather than becoming infinity.
- Leading apostrophe input forces text; `TRUE`/`FALSE` become booleans;
  empty typed input clears the cell.
- Integer-oriented functions document truncation and domain rules in their
  per-function specs. Domain violations use documented spreadsheet errors
  such as `#NUM!`, `#VALUE!`, or `#DIV/0!`.
- Uncalled lambda values at cell boundaries become `#CALC!`; negative zero is
  normalized to positive zero when stored.

These rules make calculation results explicit and testable, but they are not a
claim of complete Excel compatibility. `docs/SPEC-OPEN.md` remains the list of
unresolved compatibility questions.

## 5. Error model

Two error layers must remain distinct:

1. **Spreadsheet errors** are ordinary values (`#DIV/0!`, `#VALUE!`, `#REF!`,
   `#NAME?`, `#NUM!`, `#N/A`, `#NULL!`, `#SPILL!`, `#CALC!`, `#CIRC!`) and can
   flow through formulas according to function semantics.
2. **Fatal evaluation errors** (`step budget exceeded`, `depth exceeded`,
   `timeout`, `cancelled`) abort the current recalculation/evaluation. They are
   operational errors and must not be rendered as fake numeric results.

Hosts should surface fatal errors operationally, preserve the workbook input,
and allow retry after changing input or resource settings.

## 6. Resource limits and denial-of-service controls

Current limits include:

| Resource | Limit/default |
| --- | ---: |
| Formula text | 64 KiB |
| AST nodes | 10,000 |
| Parser/evaluator nesting depth | 256 |
| Evaluation steps per recalculation | 1,000,000 default, configurable |
| Wall-clock evaluation deadline | 10 seconds default, configurable/disableable |
| Dynamic arrays | 1,000,000 cells |
| Sheet bounds | 1,048,576 rows × 16,384 columns |
| Recalculation passes | 128 |
| Cell text produced by REPT/TEXTJOIN/CONCAT/CONCATENATE | 32,767 bytes |
| CLI batch payload | 1 MiB |
| CLI batch shape | 64 sheets / 10,000 cells / 1,000 evaluations |

Iterative scalar kernels that depend on unbounded input magnitudes either
terminate once overflow makes the result known or account iterations against
the shared step/deadline/cancellation limits. Examples covered in regression
tests include `FACTDOUBLE`, `COMBIN`, `BINOM.INV`/`CRITBINOM`, and `VDB`.

Cancellation is cooperative. Native hosts can share `CancellationToken` across
threads; WASM hosts normally rely on timeout/step bounds plus worker/process
termination because a blocked JS worker cannot call back into the same object.

Remaining limitation: Rust does not provide exact process-memory accounting
inside the library. Input sizes, array dimensions, text output, AST shape, and
work steps are capped, but there is no precise byte budget for every workbook
object. A host that accepts untrusted large workbooks should enforce memory in
its process/container boundary.

## 7. Consumers and integration state

### FAST / Office

FAST's Office/XLSX path currently consumes a **vendored copy** of the WASM
package under `modules/fast/vendor/calc-wasm/`, loaded by
`modules/fast/server/office/calc-engine.mjs`; `modules/fast/scripts/build-calc-engine.mjs`
copies a build from `modules/math-engine` into FAST. FAST previously also
carried a duplicated `modules/fast/math-engine/` source/fixture tree; that
duplicate (and the duplicated `modules/fast/base/` tree) was removed by the
storage cleanup for #248, leaving `modules/math-engine` and `modules/base`
as the only canonical sources. The vendored `calc-wasm` build artifact above
remains a build copy.

Verification in #271 identified artifact drift: FAST's compiled artifact exposes
the old constructor/getValue surface but lacks canonical `WasmWorkbook.empty()`,
`getCalculatedValue()`, `setEvaluationTimeoutMs()` and `setMaxEvalSteps()`.
FAST's adapter probes the artifact and fails closed for workbook shapes the old
artifact cannot represent. A complete fix requires rebuilding the WASM artifact
from the canonical tree (see `modules/fast/vendor/calc-wasm/NOTICE.md`) and
refreshing FAST's generated bundle; until then the runtime must be reported as
the legacy path, not as completed canonical Math Engine integration.

### DevAgent

DevAgent currently has only a product-adapter placeholder
(`math.engine`, `not_connected`). There is no permissioned structured
calculation invocation path. The new CLI batch interface is a module-local
transport-neutral mechanism DevAgent can wrap once the shared invocation and
authorization contract exists.

### HOME

HOME registry already exposes Math Engine as a library with `formulas`
available and `calculator` planned. `devmoter.module.json` matches those
facts. It deliberately declares no HTTP endpoints because library modules must
not pretend to expose independent endpoints.

## 8. Items requiring the shared integration contract

The following must not be invented unilaterally in this module:

1. permissioned cross-module invocation envelopes (module identity, caller
   identity, project/session scope, capabilities, approval provenance);
2. cross-module timeout/cancellation propagation and correlation IDs;
3. workbook/document references shared across FAST, Office, BASE, and
   DevAgent, including persistence and confidentiality labels;
4. standardized invocation audit events and redaction rules;
5. artifact versioning/reproducible-build metadata for distributing the WASM
   package to FAST/Office.

Until those contracts land in `integration/modules-core` and related PRs,
consumers can use the local Rust/WASM/CLI interfaces directly inside their own
trust boundary, but must not claim a completed cross-module Math Engine
integration.

## 9. Verification commands

Canonical module checks:

```sh
cargo test --workspace
python3 tests/fixtures/validate.py tests/fixtures crates/calc-functions/tests/fixtures
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo check -p calc-wasm --target wasm32-unknown-unknown
cargo bench -p calc-core
```

Benchmarks are regression evidence, not Excel-correctness proof. Fixture tests
and per-function unit tests are the correctness gate.
