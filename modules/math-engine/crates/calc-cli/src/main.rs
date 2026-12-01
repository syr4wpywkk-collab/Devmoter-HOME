//! calc-cli: development CLI for evaluating formulas.
//!
//! Composes `calc-core` (engine) with `calc-functions` (standard
//! registry) — the composition root for the library crates (v2 §3).

use std::io::Read;
use std::process::ExitCode;
use std::time::Duration;

use calc_core::{CalcEngine, CellInput, EngineError, SplitMix64, Value};
use serde::{Deserialize, Serialize};

const USAGE: &str = r#"calc-cli — development CLI for the calc engine

USAGE:
    calc-cli <COMMAND>

COMMANDS:
    eval <FORMULA>   Evaluate a formula on an empty Sheet1 (with or without '=')
    batch            Read a schemaVersion:1 JSON batch request from stdin
    functions        List registered worksheet function names, one per line
    help             Print this message

BATCH REQUEST:
    {"schemaVersion":1,"sheets":["Sheet1"],"cells":[],"evaluate":[]}
    Optional: seed, timeoutMs, maxSteps. See docs/INTEGRATION.md.
"#;

/// Outcome of parsing and dispatching a command line.
enum Outcome {
    /// Print to stdout, exit 0.
    Ok(String),
    /// Print to stderr, exit with the given code.
    Err(u8, String),
}

/// Engine with the standard function registry installed — the point
/// where calc-core and calc-functions are composed.
fn engine() -> CalcEngine {
    let mut e = CalcEngine::new();
    e.set_registry(Box::new(calc_functions::default_registry()));
    e.add_sheet("Sheet1").expect("fresh engine");
    e
}

// ---------- structured batch requests ----------

/// Maximum JSON batch payload. Batches are ephemeral calculation
/// requests, not workbook import files; larger state belongs in the
/// embedding application and its persistence layer.
const MAX_BATCH_BYTES: usize = 1024 * 1024;
const MAX_BATCH_SHEETS: usize = 64;
const MAX_BATCH_CELLS: usize = 10_000;
const MAX_BATCH_EVALUATIONS: usize = 1_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchRequest {
    schema_version: u32,
    #[serde(default)]
    sheets: Vec<String>,
    #[serde(default)]
    cells: Vec<BatchCellOperation>,
    #[serde(default)]
    evaluate: Vec<BatchEvalOperation>,
    seed: Option<u32>,
    timeout_ms: Option<u64>,
    max_steps: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchCellOperation {
    sheet: String,
    address: String,
    input: Option<String>,
    value: Option<JsonCellValue>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchEvalOperation {
    sheet: String,
    formula: String,
}

/// JSON-compatible value shape shared with the WASM interface. Only
/// scalar non-error values are accepted as batch cell input; arrays and
/// errors can appear in results.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum JsonCellValue {
    Blank,
    Number {
        value: f64,
    },
    Text {
        value: String,
    },
    Boolean {
        value: bool,
    },
    Error {
        code: String,
    },
    Array {
        rows: u32,
        cols: u32,
        values: Vec<Vec<JsonCellValue>>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchResponse {
    schema_version: u32,
    ok: bool,
    results: Vec<BatchEvalResult>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchEvalResult {
    index: usize,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<JsonCellValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<BatchError>,
}

#[derive(Debug, Serialize)]
struct BatchError {
    code: String,
    message: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchFailure {
    schema_version: u32,
    ok: bool,
    error: BatchError,
}

fn json_string<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).expect("batch response serialization is infallible")
}

fn batch_failure(code: &str, message: impl Into<String>, exit_code: u8) -> Outcome {
    let body = json_string(&BatchFailure {
        schema_version: 1,
        ok: false,
        error: BatchError {
            code: code.to_owned(),
            message: message.into(),
        },
    });
    Outcome::Err(exit_code, format!("{body}\n"))
}

fn invalid_batch(message: impl Into<String>) -> Outcome {
    batch_failure("invalid-request", message, 2)
}

fn value_to_json(v: &Value) -> JsonCellValue {
    match v {
        Value::Blank => JsonCellValue::Blank,
        Value::Number(n) => JsonCellValue::Number { value: *n },
        Value::Text(s) => JsonCellValue::Text { value: s.clone() },
        Value::Boolean(b) => JsonCellValue::Boolean { value: *b },
        Value::Error(e) => JsonCellValue::Error {
            code: e.code().to_owned(),
        },
        Value::Array(a) => JsonCellValue::Array {
            rows: a.rows(),
            cols: a.cols(),
            values: (0..a.rows())
                .map(|r| {
                    (0..a.cols())
                        .map(|c| value_to_json(a.get(r, c).unwrap_or(&Value::Blank)))
                        .collect()
                })
                .collect(),
        },
        Value::Lambda(_) => JsonCellValue::Error {
            code: calc_core::CalcError::Calc.code().to_owned(),
        },
        Value::Reference(_) => JsonCellValue::Error {
            code: calc_core::CalcError::Value.code().to_owned(),
        },
    }
}

fn engine_error_result(index: usize, e: &EngineError) -> BatchEvalResult {
    let code = match e {
        EngineError::Parse(_) => "formula-parse-error",
        EngineError::Workbook(_) => "workbook-error",
        EngineError::Eval(calc_core::EvalError::StepBudgetExceeded) => "step-budget-exceeded",
        EngineError::Eval(calc_core::EvalError::ArrayMemoryLimitExceeded) => "array-memory-limit-exceeded",
        EngineError::Eval(calc_core::EvalError::Timeout) => "evaluation-timeout",
        EngineError::Eval(calc_core::EvalError::Cancelled) => "evaluation-cancelled",
        EngineError::Eval(calc_core::EvalError::DepthExceeded) => "evaluation-depth-exceeded",
    };
    BatchEvalResult {
        index,
        ok: false,
        value: None,
        error: Some(BatchError {
            code: code.to_owned(),
            message: e.to_string(),
        }),
    }
}

fn apply_batch_cell(
    engine: &mut CalcEngine,
    op: &BatchCellOperation,
    index: usize,
) -> Result<(), String> {
    if op.input.is_some() == op.value.is_some() {
        return Err(format!(
            "cells[{index}] must contain exactly one of `input` or `value`"
        ));
    }
    let result = if let Some(input) = &op.input {
        if input.is_empty() {
            engine.clear_cell(&op.sheet, &op.address)
        } else {
            engine.set_cell(&op.sheet, &op.address, CellInput::from_typed(input))
        }
    } else {
        match op.value.as_ref().expect("exactly-one checked") {
            JsonCellValue::Blank => engine.clear_cell(&op.sheet, &op.address),
            JsonCellValue::Number { value } if value.is_finite() => engine.set_cell(
                &op.sheet,
                &op.address,
                CellInput::Value(Value::Number(*value)),
            ),
            JsonCellValue::Number { .. } => {
                return Err(format!("cells[{index}].value must be a finite number"));
            }
            JsonCellValue::Text { value } => engine.set_cell(
                &op.sheet,
                &op.address,
                CellInput::Value(Value::Text(value.clone())),
            ),
            JsonCellValue::Boolean { value } => engine.set_cell(
                &op.sheet,
                &op.address,
                CellInput::Value(Value::Boolean(*value)),
            ),
            JsonCellValue::Error { .. } | JsonCellValue::Array { .. } => {
                return Err(format!(
                    "cells[{index}].value only accepts blank, number, text, or boolean"
                ));
            }
        }
    };
    result.map_err(|e| format!("cells[{index}] failed: {e}"))
}

fn run_batch_bytes(bytes: &[u8]) -> Outcome {
    if bytes.len() > MAX_BATCH_BYTES {
        return invalid_batch(format!("batch request exceeds {MAX_BATCH_BYTES} bytes"));
    }
    let req: BatchRequest = match serde_json::from_slice(bytes) {
        Ok(req) => req,
        Err(e) => return invalid_batch(format!("malformed JSON batch request: {e}")),
    };
    if req.schema_version != 1 {
        return invalid_batch("schemaVersion must be 1");
    }
    if req.sheets.len() > MAX_BATCH_SHEETS {
        return invalid_batch(format!("at most {MAX_BATCH_SHEETS} sheets per batch"));
    }
    if req.cells.len() > MAX_BATCH_CELLS {
        return invalid_batch(format!(
            "at most {MAX_BATCH_CELLS} cell operations per batch"
        ));
    }
    if req.evaluate.len() > MAX_BATCH_EVALUATIONS {
        return invalid_batch(format!(
            "at most {MAX_BATCH_EVALUATIONS} evaluations per batch"
        ));
    }
    if req.timeout_ms == Some(0) {
        return invalid_batch("timeoutMs must be positive when present");
    }
    if req.max_steps == Some(0) {
        return invalid_batch("maxSteps must be positive when present");
    }

    let mut engine = engine();
    if let Some(seed) = req.seed {
        engine.set_rng(Box::new(SplitMix64::new(u64::from(seed))));
    }
    if let Some(ms) = req.timeout_ms {
        engine.set_evaluation_timeout(Some(Duration::from_millis(ms)));
    }
    if let Some(max_steps) = req.max_steps {
        engine.set_max_eval_steps(max_steps);
    }
    let mut sheet_names: Vec<String> = vec!["Sheet1".to_owned()];
    let mut requested = std::collections::HashSet::new();
    for sheet in &req.sheets {
        if !requested.insert(sheet) {
            return invalid_batch(format!("duplicate sheet `{sheet}`"));
        }
        if sheet != "Sheet1" {
            if let Err(e) = engine.add_sheet(sheet) {
                return invalid_batch(format!("invalid sheet `{sheet}`: {e}"));
            }
            sheet_names.push(sheet.clone());
        }
    }
    for op in &req.cells {
        if !sheet_names.iter().any(|s| s == &op.sheet) {
            return invalid_batch(format!("unknown sheet `{}`", op.sheet));
        }
    }
    for op in &req.evaluate {
        if !sheet_names.iter().any(|s| s == &op.sheet) {
            return invalid_batch(format!("unknown sheet `{}`", op.sheet));
        }
    }
    for (i, op) in req.cells.iter().enumerate() {
        if let Err(e) = apply_batch_cell(&mut engine, op, i) {
            return invalid_batch(e);
        }
    }

    let mut results = Vec::with_capacity(req.evaluate.len());
    let mut fatal = false;
    for (i, op) in req.evaluate.iter().enumerate() {
        if fatal {
            results.push(BatchEvalResult {
                index: i,
                ok: false,
                value: None,
                error: Some(BatchError {
                    code: "not-run".to_owned(),
                    message: "evaluation skipped after a fatal engine error".to_owned(),
                }),
            });
            continue;
        }
        let formula = op.formula.strip_prefix('=').unwrap_or(&op.formula);
        match engine.eval_formula(&op.sheet, formula) {
            Ok(v) => results.push(BatchEvalResult {
                index: i,
                ok: true,
                value: Some(value_to_json(&v)),
                error: None,
            }),
            Err(e) => {
                fatal = matches!(e, EngineError::Eval(_));
                results.push(engine_error_result(i, &e));
            }
        }
    }
    Outcome::Ok(format!(
        "{}\n",
        json_string(&BatchResponse {
            schema_version: 1,
            ok: true,
            results,
        })
    ))
}

fn run_batch_stdin() -> Outcome {
    let mut bytes = Vec::new();
    let result = std::io::stdin()
        .lock()
        .take((MAX_BATCH_BYTES + 1) as u64)
        .read_to_end(&mut bytes);
    match result {
        Ok(_) => run_batch_bytes(&bytes),
        Err(e) => batch_failure("input-error", format!("failed to read stdin: {e}"), 2),
    }
}

fn run(args: &[String]) -> Outcome {
    match args.first().map(String::as_str) {
        None | Some("help") | Some("--help") | Some("-h") => Outcome::Ok(USAGE.to_string()),
        Some("eval") => match args.get(1) {
            None => Outcome::Err(
                2,
                "error: `eval` requires a <FORMULA> argument\n".to_string(),
            ),
            Some(formula) => match engine().eval_formula("Sheet1", formula) {
                Ok(v) => Outcome::Ok(render(&v)),
                Err(e) => Outcome::Err(3, error_message(formula, &e)),
            },
        },
        Some("batch") => run_batch_stdin(),
        Some("functions") => {
            let mut names: Vec<&str> = calc_functions::registered_names().collect();
            names.sort_unstable();
            let mut out = names.join("\n");
            out.push('\n');
            Outcome::Ok(out)
        }
        Some(other) => Outcome::Err(2, format!("error: unknown command `{other}`\n\n{USAGE}")),
    }
}

/// Rows of an array result printed before the rest is elided.
const MAX_ARRAY_ROWS: u32 = 50;

/// A scalar prints as itself; an array prints one row per line with
/// tab-separated cells, under a `<array RxC>` header.
fn render(v: &Value) -> String {
    let Value::Array(a) = v else {
        return format!("{v}\n");
    };
    let mut out = format!("<array {}x{}>\n", a.rows(), a.cols());
    for r in 0..a.rows().min(MAX_ARRAY_ROWS) {
        let row: Vec<String> = (0..a.cols())
            .map(|c| a.get(r, c).map(cell_text).unwrap_or_default())
            .collect();
        out.push_str(&row.join("\t"));
        out.push('\n');
    }
    if a.rows() > MAX_ARRAY_ROWS {
        out.push_str(&format!("... {} more rows\n", a.rows() - MAX_ARRAY_ROWS));
    }
    out
}

/// A cell's display text with `\\`, tab and line breaks escaped, so they
/// cannot be mistaken for the column and row separators.
fn cell_text(v: &Value) -> String {
    let mut out = String::new();
    for ch in v.to_string().chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c => out.push(c),
        }
    }
    out
}

/// A syntax error also gets its 1-based character column and a caret
/// under that position on the line where it occurs. The caret's indent
/// copies tabs and uses an ideographic space under wide (CJK) characters
/// so it lines up in a terminal.
fn error_message(formula: &str, e: &EngineError) -> String {
    let EngineError::Parse(p) = e else {
        return format!("error: {e}\n");
    };
    let Some(before) = formula.get(..p.offset) else {
        return format!("error: {e}\n");
    };
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    let line_end = formula[p.offset..]
        .find(['\r', '\n'])
        .map_or(formula.len(), |i| p.offset + i);
    let indent: String = formula[line_start..p.offset]
        .chars()
        .map(|c| match c {
            '\t' => '\t',
            c if is_wide(c) => '\u{3000}',
            _ => ' ',
        })
        .collect();
    format!(
        "error: {e} (character {})\n  {}\n  {indent}^\n",
        before.chars().count() + 1,
        &formula[line_start..line_end],
    )
}

/// East Asian wide/fullwidth characters (two terminal columns).
fn is_wide(c: char) -> bool {
    matches!(c as u32,
        0x1100..=0x115F | 0x2E80..=0x303E | 0x3041..=0x33FF | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF | 0xA000..=0xA4CF | 0xAC00..=0xD7A3 | 0xF900..=0xFAFF
        | 0xFE30..=0xFE4F | 0xFF00..=0xFF60 | 0xFFE0..=0xFFE6
        | 0x1F300..=0x1F64F | 0x1F900..=0x1F9FF | 0x20000..=0x3FFFD)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Outcome::Ok(msg) => {
            print!("{msg}");
            ExitCode::SUCCESS
        }
        Outcome::Err(code, msg) => {
            eprint!("{msg}");
            ExitCode::from(code)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn no_args_prints_usage() {
        match run(&args(&[])) {
            Outcome::Ok(msg) => assert!(msg.contains("eval <FORMULA>")),
            Outcome::Err(..) => panic!("expected Ok"),
        }
    }

    #[test]
    fn eval_without_formula_is_usage_error() {
        match run(&args(&["eval"])) {
            Outcome::Err(2, msg) => assert!(msg.contains("requires a <FORMULA>")),
            _ => panic!("expected usage error"),
        }
    }

    #[test]
    fn eval_computes_with_standard_registry() {
        match run(&args(&["eval", "=SUM(1,2,3)+1"])) {
            Outcome::Ok(msg) => assert_eq!(msg, "7\n"),
            Outcome::Err(..) => panic!("expected evaluated result"),
        }
    }

    #[test]
    fn eval_error_is_reported() {
        match run(&args(&["eval", "=NOSUCHFN(1)"])) {
            Outcome::Ok(msg) => assert!(msg.contains("#NAME?")),
            Outcome::Err(..) => panic!("expected #NAME? value"),
        }
    }

    #[test]
    fn array_result_prints_its_cells() {
        match run(&args(&["eval", "=SEQUENCE(3)"])) {
            Outcome::Ok(msg) => assert_eq!(msg, "<array 3x1>\n1\n2\n3\n"),
            Outcome::Err(..) => panic!("expected array"),
        }
        match run(&args(&["eval", "={1,\"a\";TRUE,#N/A}"])) {
            Outcome::Ok(msg) => assert_eq!(msg, "<array 2x2>\n1\ta\nTRUE\t#N/A\n"),
            Outcome::Err(..) => panic!("expected array"),
        }
    }

    #[test]
    fn array_text_separators_are_escaped() {
        match run(&args(&[
            "eval",
            "={\"a\"&CHAR(9)&\"b\",\"c\"&CHAR(10)&\"d\\\"}",
        ])) {
            Outcome::Ok(msg) => assert_eq!(msg, "<array 1x2>\na\\tb\tc\\nd\\\\\n"),
            Outcome::Err(..) => panic!("expected array"),
        }
    }

    #[test]
    fn large_array_result_is_elided() {
        match run(&args(&["eval", "=SEQUENCE(60)"])) {
            Outcome::Ok(msg) => {
                assert_eq!(msg.lines().count(), 52);
                assert!(msg.ends_with("50\n... 10 more rows\n"), "{msg}");
            }
            Outcome::Err(..) => panic!("expected array"),
        }
    }

    #[test]
    fn syntax_error_points_at_position_in_input() {
        match run(&args(&["eval", "==1"])) {
            Outcome::Err(3, msg) => assert_eq!(
                msg,
                "error: unexpected token at byte 1 (character 2)\n  ==1\n   ^\n"
            ),
            _ => panic!("expected syntax error"),
        }
        match run(&args(&["eval", "=\"あ\"+"])) {
            Outcome::Err(3, msg) => assert!(
                msg.ends_with("(character 6)\n  =\"あ\"+\n    \u{3000}  ^\n"),
                "{msg}"
            ),
            _ => panic!("expected syntax error"),
        }
    }

    #[test]
    fn syntax_error_caret_is_on_the_failing_line() {
        match run(&args(&["eval", "=1+\n\t2+"])) {
            Outcome::Err(3, msg) => assert!(msg.ends_with("\n  \t2+\n  \t  ^\n"), "{msg:?}"),
            _ => panic!("expected syntax error"),
        }
    }

    #[test]
    fn unknown_command_errors() {
        match run(&args(&["frob"])) {
            Outcome::Err(2, msg) => assert!(msg.contains("unknown command `frob`")),
            _ => panic!("expected unknown-command error"),
        }
    }

    #[test]
    fn functions_lists_standard_registry() {
        match run(&args(&["functions"])) {
            Outcome::Ok(msg) => {
                assert_eq!(msg.lines().count(), 501);
                assert!(msg.lines().any(|n| n == "SUM"));
                assert!(msg.lines().any(|n| n == "REDUCE"));
            }
            Outcome::Err(..) => panic!("expected function inventory"),
        }
    }

    fn batch_json(bytes: &[u8]) -> serde_json::Value {
        match run_batch_bytes(bytes) {
            Outcome::Ok(msg) | Outcome::Err(_, msg) => serde_json::from_str(&msg).unwrap(),
        }
    }

    #[test]
    fn batch_executes_typed_cells_and_structured_evaluation() {
        let request = br#"{
            "schemaVersion": 1,
            "sheets": ["Sheet1", "Data"],
            "seed": 42,
            "cells": [
                {"sheet":"Data","address":"A1","value":{"kind":"number","value":2}},
                {"sheet":"Sheet1","address":"A2","input":"=Data!A1*3"}
            ],
            "evaluate": [
                {"sheet":"Sheet1","formula":"=A2+1"},
                {"sheet":"Sheet1","formula":"=1/0"}
            ]
        }"#;
        let out = batch_json(request);
        assert_eq!(out["schemaVersion"], 1);
        assert_eq!(out["ok"], true);
        assert_eq!(out["results"][0]["ok"], true);
        assert_eq!(out["results"][0]["value"]["kind"], "number");
        assert_eq!(out["results"][0]["value"]["value"], 7.0);
        assert_eq!(out["results"][1]["ok"], true);
        assert_eq!(out["results"][1]["value"]["kind"], "error");
        assert_eq!(out["results"][1]["value"]["code"], "#DIV/0!");
    }

    #[test]
    fn batch_seed_makes_volatile_results_reproducible() {
        let request = br#"{
            "schemaVersion": 1,
            "seed": 123,
            "cells": [{"sheet":"Sheet1","address":"A1","input":"=RAND()"}],
            "evaluate": [{"sheet":"Sheet1","formula":"=A1"}]
        }"#;
        let a = batch_json(request);
        let b = batch_json(request);
        assert_eq!(a, b);
        assert_eq!(a["results"][0]["value"]["kind"], "number");
    }

    #[test]
    fn batch_rejects_malformed_and_unknown_shape() {
        let malformed = batch_json(b"{");
        assert_eq!(malformed["ok"], false);
        assert_eq!(malformed["error"]["code"], "invalid-request");

        let unknown = batch_json(br#"{"schemaVersion":1,"unexpected":true}"#);
        assert_eq!(unknown["error"]["code"], "invalid-request");

        let wrong_version = batch_json(br#"{"schemaVersion":2}"#);
        assert_eq!(wrong_version["error"]["code"], "invalid-request");
    }

    #[test]
    fn batch_rejects_ambiguous_cell_operation() {
        let out = batch_json(br#"{
            "schemaVersion":1,
            "cells":[{"sheet":"Sheet1","address":"A1","input":"1","value":{"kind":"number","value":1}}]
        }"#);
        assert_eq!(out["ok"], false);
        assert_eq!(out["error"]["code"], "invalid-request");
    }

    #[test]
    fn batch_step_budget_is_a_structured_result_error() {
        let out = batch_json(
            br#"{
            "schemaVersion":1,
            "maxSteps":1,
            "evaluate":[
                {"sheet":"Sheet1","formula":"=1+1"},
                {"sheet":"Sheet1","formula":"=2+2"}
            ]
        }"#,
        );
        assert_eq!(out["ok"], true);
        assert_eq!(out["results"][0]["ok"], false);
        assert_eq!(out["results"][0]["error"]["code"], "step-budget-exceeded");
        assert_eq!(out["results"][1]["error"]["code"], "not-run");
    }

    #[test]
    fn batch_payload_size_is_capped() {
        let bytes = vec![b' '; MAX_BATCH_BYTES + 1];
        let out = batch_json(&bytes);
        assert_eq!(out["ok"], false);
        assert_eq!(out["error"]["code"], "invalid-request");
    }
}
