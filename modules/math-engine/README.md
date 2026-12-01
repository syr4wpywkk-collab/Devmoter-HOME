# rust-math-engine

DevMoter Calc Engine — a Rust spreadsheet formula engine evaluating an
Excel-style formula subset, with WASM bindings for DevMoter Office.

- **Scope:** **501 registered worksheet functions** across aggregate,
  logical, math, lookup, text, date/time, statistics, dynamic-array,
  functional, engineering, financial, compatibility, database, and
  information categories. Full Excel compatibility is an explicit
  non-goal; per-function semantics are documented in `docs/functions/`.
- **Engine:** incremental (differential) recalculation over a static
  dependency graph — editing a cell re-evaluates only its transitive
  dependents plus volatile cells (`RAND`, `RANDARRAY`, `RANDBETWEEN`,
  `TODAY`, `NOW`, `INDIRECT`, `OFFSET`), with cycle detection (`#CIRC!`)
  and dynamic-array spilling
  (`#SPILL!`).
- **Priorities:** correctness, file preservation, declared compatibility,
  incremental recalculation, performance, AI integration — in that order.
- **Non-goals:** VBA/macros, pivot tables, chart rendering, Power Query,
  external workbook references, iterative calculation, network access.

## Layout

- `crates/calc-core` — values, lexer/parser/AST, workbook, dependency
  graph, evaluator, `CalcEngine` (std-only, no external dependencies)
- `crates/calc-functions` — the standard function library, one file per
  function under `src/<category>/`, plus shared `common/` helpers and
  the `default_registry()` composition point
- `crates/calc-cli` — development CLI for single formulas, structured
  JSON batch evaluation, and function inventory
- `crates/calc-wasm` — wasm-bindgen boundary with typed JSON values
- `devmoter.module.json` — integration contract v1 module manifest
- `docs/INTEGRATION.md` — integration inventory, interfaces, precision,
  resource limits, consumers, and shared-contract dependencies
- `tests/fixtures` — golden compatibility fixtures (FORMAT.md format)
- `docs/IMPLEMENTATION_PLAN.md`, `docs/FUNCTION_PLAN_V2.md` — the plans;
  `docs/adr/` — design decisions; `docs/SPEC-OPEN.md` — open
  Excel-compat questions

## Testing

```sh
cargo test --workspace            # full suite: unit, engine, golden fixtures
```

Golden fixtures live in `tests/fixtures/golden-*.json` and are exercised
by the `golden_*` harnesses under `crates/*/tests/`. Validate fixture
files after editing:

```sh
python3 tests/fixtures/validate.py tests/fixtures crates/calc-functions/tests/fixtures
```

## Benchmarks

```sh
cargo bench -p calc-core          # parse_bench + recalc_bench + scaffold
```

`recalc_bench` covers the plan §11 scenarios (initial calc, single-cell
change, 1% change, full change) on chain/wide dependency shapes.

## Example and CLI

```sh
cargo run -p calc-core --example end_to_end   # spill + LAMBDA + lookup demo
cargo run -p calc-cli -- eval "=SUM(1,2,3)"   # evaluate a formula
cargo run -p calc-cli -- functions            # list the 501 registered functions
printf '%s\n' '{"schemaVersion":1,"evaluate":[{"sheet":"Sheet1","formula":"=SUM(1,2,3)"}]}' \
  | cargo run -p calc-cli -- batch             # structured JSON evaluation
```

## License

All rights reserved — see `LICENSE`. This project is proprietary:
no use, copying, modification, or distribution is permitted without
the copyright holder's prior written permission. (This supersedes the
earlier `MIT OR Apache-2.0` plan; the license may be revisited later.)
