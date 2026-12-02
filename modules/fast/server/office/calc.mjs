// Calc engine adapter: runs the rust-math-engine WASM build over a parsed
// workbook model and projects computed values per cell.
//
// The canonical Office calculation adapter lives in modules/office. Current
// FAST installations may still contain the older vendored WASM artifact, so
// this module probes the artifact and uses the canonical adapter only when the
// required snapshot/empty-workbook interface exists. The legacy path below is
// deliberately conservative: it refuses inputs whose semantics the old artifact
// cannot represent instead of fabricating plausible values.
import {
  createWasmWorkbookFactory,
  recalculateWorkbook as recalculateWorkbookCanonical,
  DEFAULT_RECALC_MAX_CELLS,
} from "../../../office/packages/xlsx/src/calculation.ts";
import { loadCalcEngine } from "./calc-engine.mjs";
import { runOfficeTask } from "./office-task.mjs";

let loadedEngine;
const engine = () => (loadedEngine ??= loadCalcEngine());

// Synchronous WASM recalculation blocks the event loop; keep the evaluated
// model small enough that a get/save round trip stays interactive.
export const RECALC_MAX_CELLS = DEFAULT_RECALC_MAX_CELLS;

const scalar = (cell) => {
  if (!cell || cell.kind === "blank") return {};
  if (cell.kind === "number" || cell.kind === "boolean" || cell.kind === "text") {
    return typeof cell.value !== "number" || Number.isFinite(cell.value) ? { value: cell.value } : {};
  }
  if (cell.kind === "error") return { value: cell.code, error: true };
  if (cell.kind === "array") {
    const first = cell.values?.[0]?.[0];
    return scalar(first ?? { kind: "error", code: "#SPILL!" });
  }
  return {};
};

const cached = (cell) => ({
  ...(cell.value !== undefined ? { value: cell.value } : {}),
  ...(cell.error ? { error: true } : {}),
});

const SHEET1_REFERENCE = /(?:^|[^A-Za-z0-9_])(?:'Sheet1'|Sheet1)!/i;

function workbookHasLiteralError(workbook) {
  return workbook.sheets.some((sheet) =>
    [...sheet.cells.values()].some((cell) => cell.error && !cell.formula));
}

function workbookReferencesImplicitSheet1(workbook) {
  if (workbook.sheets.some((sheet) => sheet.name === "Sheet1")) return false;
  return workbook.sheets.some((sheet) =>
    [...sheet.cells.values()].some((cell) => typeof cell.formula === "string" && SHEET1_REFERENCE.test(cell.formula)));
}

/** Describe which canonical WASM boundary the bundled artifact implements. */
export function probeCalcEngine(calc) {
  const probe = typeof calc.WasmWorkbook.empty === "function" ? calc.WasmWorkbook.empty() : new calc.WasmWorkbook();
  try {
    return {
      emptyWorkbook: typeof calc.WasmWorkbook.empty === "function",
      calculatedSnapshot: typeof probe.getCalculatedValue === "function",
      evaluationTimeout: typeof probe.setEvaluationTimeoutMs === "function",
      evaluationStepLimit: typeof probe.setMaxEvalSteps === "function",
    };
  } finally {
    try {
      probe.free?.();
    } catch {
      // Teardown failure must not replace interface detection.
    }
  }
}

const canonicalInterface = (probe) =>
  probe.emptyWorkbook && probe.calculatedSnapshot && probe.evaluationTimeout && probe.evaluationStepLimit;

function unavailable(reason, engineInterface) {
  return { status: "unavailable", reason, engineInterface };
}

/**
 * Evaluate every stored cell of the workbook model in-process.
 * Returns a structured status. `calculated` and `partial` include projected
 * sheet values; `partial` preserves cached values only for cells the engine
 * rejected or could not read. `unavailable`/`too_large` never pretend to be a
 * successful calculation.
 */
export async function recalcWorkbookInProcess(workbook) {
  let cells = 0;
  for (const sheet of workbook.sheets) cells += sheet.cells.size;
  if (cells > RECALC_MAX_CELLS) {
    return { status: "too_large", cellCount: cells, maxCells: RECALC_MAX_CELLS, engineInterface: "unknown" };
  }

  let calc;
  try {
    calc = engine();
  } catch {
    return unavailable("engine_create_failed", "unknown");
  }

  let probe;
  try {
    probe = probeCalcEngine(calc);
  } catch {
    return unavailable("engine_create_failed", "unknown");
  }
  const engineInterface = canonicalInterface(probe) ? "canonical" : "legacy";

  if (engineInterface === "canonical") {
    try {
      return { ...recalculateWorkbookCanonical(workbook, createWasmWorkbookFactory(calc), { maxCells: RECALC_MAX_CELLS }), engineInterface };
    } catch {
      return unavailable("evaluation_failed", engineInterface);
    }
  }

  // The legacy artifact always starts with an empty Sheet1 and has no empty()
  // constructor. Literal error cells and references to a Sheet1 absent from the
  // source workbook cannot be represented faithfully through that artifact.
  if (workbookHasLiteralError(workbook)) return unavailable("evaluation_failed", engineInterface);
  if (workbookReferencesImplicitSheet1(workbook)) return unavailable("sheet_rejected", engineInterface);

  let wb;
  try {
    wb = new calc.WasmWorkbook();
  } catch {
    return unavailable("engine_create_failed", engineInterface);
  }

  try {
    const sheets = [];
    let reusedDefaultSheet = false;
    for (const sheet of workbook.sheets) {
      try {
        if (sheet.name === "Sheet1" && !reusedDefaultSheet) reusedDefaultSheet = true;
        else wb.addSheet(sheet.name);
      } catch {
        return unavailable("sheet_rejected", engineInterface);
      }
      sheets.push({ model: sheet, name: sheet.name });
    }

    let skippedCells = 0;
    const rejected = new Map();
    for (const { model: sheet, name } of sheets) {
      for (const [ref, cell] of sheet.cells) {
        try {
          if (cell.formula !== undefined && cell.formula !== "") wb.setCell(name, ref, `=${cell.formula}`);
          else if (typeof cell.value === "number" || typeof cell.value === "boolean" || typeof cell.value === "string") {
            wb.setCellValue(name, ref, cell.value);
          }
        } catch {
          skippedCells += 1;
          const refs = rejected.get(name) ?? new Set();
          refs.add(ref);
          rejected.set(name, refs);
        }
      }
    }

    let report;
    try {
      report = wb.recalculate();
    } catch {
      return unavailable("evaluation_failed", engineInterface);
    }

    const snapshot = typeof wb.getCalculatedValue === "function" ? "getCalculatedValue" : "getValue";
    const bySheet = new Map();
    for (const { model: sheet, name } of sheets) {
      const values = new Map();
      for (const [ref, cell] of sheet.cells) {
        if (rejected.get(name)?.has(ref)) {
          values.set(ref, cached(cell));
          continue;
        }
        try {
          values.set(ref, scalar(wb[snapshot](name, ref)));
        } catch {
          values.set(ref, cached(cell));
          skippedCells += 1;
        }
      }
      bySheet.set(sheet.name, values);
    }

    return {
      status: skippedCells === 0 ? "calculated" : "partial",
      sheets: bySheet,
      evaluated: report?.evaluated?.length ?? 0,
      cycleCells: report?.cycleCells ?? [],
      steps: report?.steps ?? 0,
      skippedCells,
      engineInterface,
    };
  } catch {
    return unavailable("evaluation_failed", engineInterface);
  } finally {
    try {
      wb.free?.();
    } catch {
      // Teardown failure must not replace the calculation result.
    }
  }
}

function serializeWorkbookForWorker(workbook) {
  return {
    ...workbook,
    sheets: workbook.sheets.map((sheet) => ({
      ...sheet,
      cells: [...sheet.cells.entries()],
    })),
  };
}

function deserializeCalcResult(result) {
  if (!result || !Array.isArray(result.sheets)) return result;
  return {
    ...result,
    sheets: new Map(
      result.sheets.map(([sheetName, entries]) => [sheetName, new Map(entries)]),
    ),
  };
}

/**
 * Evaluate every stored cell of the workbook model in an isolated child-process
 * worker (unless `options.inProcess` is true). Enforces cell count, timeout,
 * memory, and AbortSignal cancellation limits.
 */
export async function recalcWorkbook(workbook, options = {}) {
  let cells = 0;
  for (const sheet of workbook.sheets) cells += sheet.cells.size;
  if (cells > RECALC_MAX_CELLS) {
    return { status: "too_large", cellCount: cells, maxCells: RECALC_MAX_CELLS, engineInterface: "unknown" };
  }
  if (options.inProcess) {
    return recalcWorkbookInProcess(workbook);
  }
  try {
    const raw = await runOfficeTask(
      "calc:recalc",
      { workbook: serializeWorkbookForWorker(workbook) },
      {
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        maxOldSpaceMb: options.maxOldSpaceMb,
      },
    );
    return deserializeCalcResult(raw);
  } catch (err) {
    if (err?.cancelled) return unavailable("cancelled", "unknown");
    if (err?.timedOut) return unavailable("timeout", "unknown");
    if (err?.crashed) return unavailable("worker_crashed", "unknown");
    return unavailable("evaluation_failed", "unknown");
  }
}
