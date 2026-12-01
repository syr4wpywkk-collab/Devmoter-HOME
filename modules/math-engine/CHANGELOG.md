# Changelog

All notable changes to rust-math-engine are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased] / 0.1.0

- License changed from MIT (planned `MIT OR Apache-2.0`) to **All Rights Reserved** (proprietary, no permissions granted).

First development line: the v1 core plus the expanded standard function
library (501 registered worksheet functions).

### Added — core engine

- `calc-core`: value model (`Number`/`Text`/`Boolean`/`Blank`/`Error`/
  `Array`/`Lambda`), A1 lexer/Pratt parser with structured errors and
  input limits, workbook with multiple sheets, and `CalcEngine`.
- Dependency graph with iterative Tarjan SCC cycle detection (`#CIRC!`)
  and topological evaluation order.
- **Differential recalculation**: edits dirty only the changed cell's
  transitive dependents, backed by a reverse dependency index
  (`rev_cells` + per-sheet range watchers) and a per-sheet sorted member
  index for range-edge expansion.
- Volatile functions (`RAND`, `RANDBETWEEN`, `TODAY`, `NOW`) re-evaluate
  every `recalculate()` pass, including their dependents, via an
  incrementally maintained volatile set; clock and RNG are injectable.
- Dynamic-array spilling: atomic spill writes, `#SPILL!` on obstruction,
  resize/shrink re-dirtying dependents of spilled cells.
- `LET`/`LAMBDA` closures with scopes, `Invoke` evaluation, step budget
  (`MAX_EVAL_STEPS`) and depth limits.

### Added — functions

- 501 registered worksheet functions across aggregate, logical, math,
  lookup, text, datetime, statistics, array, functional, engineering,
  financial, compatibility, database, and information categories.
- Machine-readable inventory through `calc_functions::registered_names()`,
  `calc-cli functions`, and WASM `functionNames()`.
- Documented per-function semantics in `docs/functions/`; unresolved
  compatibility points stay explicit in `docs/SPEC-OPEN.md`.

### Added — infrastructure

- `calc-cli` (`eval`, structured JSON `batch`, and `functions` commands)
  and the `calc-wasm` typed-value boundary.
- Configurable evaluation step budget, monotonic wall-clock deadline, and
  cooperative cancellation token; WASM hosts can configure timeout and
  step limits.
- Integration contract v1 manifest (`devmoter.module.json`) and inventory
  documentation (`docs/INTEGRATION.md`).
- Golden fixture suite (`tests/fixtures/golden-*.json`, FORMAT.md
  format, `validate.py`) wired into `golden_*` test harnesses.
- Criterion benchmarks: `parse_bench` and `recalc_bench` (plan §11
  scenarios: initial calc, single-cell / 1% / full change).
- `end_to_end` example (spill + LAMBDA + lookup + differential recalc).
- Fuzz scaffold (`fuzz/`, excluded from the workspace).

### Performance

- Recalculation hot paths moved from O(#formulas × #visited) to
  O(out-degree + range watchers): a single edit on a 10k-cell chain went
  from ~648 ms to ~29.5 ms; a full 10k-cell touch from ~1.30 s to ~28 ms
  (x86-64, criterion).

### Known limitations / open items

- Undecided Excel-compat points are tracked in `docs/SPEC-OPEN.md`
  (e.g. intersection/union operators, `#`-spill references, whole-column
  references, locale-dependent `TEXT`/`VALUE` details); uncertain fixture
  expectations are marked `"specOpen": true` rather than guessed.
- Exact byte accounting for every workbook object is not implemented;
  memory is constrained through input, array, text, and work limits plus
  the host process boundary.
