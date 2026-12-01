import type { Workbook, WorkbookCell } from "./model.js";

/**
 * Adapter boundary for the DevMoter Math Engine WASM workbook.
 *
 * This package intentionally does not load WASM, spawn a process or perform I/O.
 * The consuming module supplies a factory for an already-local engine object.
 * Evaluation is synchronous in the current Math Engine; callers must therefore
 * keep maxCells small and isolate larger work in their own worker/process.
 */
export type CalcCellValue =
  | { kind: "blank" }
  | { kind: "number"; value: number }
  | { kind: "text"; value: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "error"; code: string }
  | { kind: "array"; rows: number; cols: number; values: CalcCellValue[][] };

export interface CalculationWorkbook {
  addSheet(name: string): void;
  /** Current sheet names in exact order, including any default sheet. */
  sheetNames(): string[];
  /** Read a single snapshot after recalculate, never trigger another evaluation. */
  getCalculatedValue(sheet: string, address: string): CalcCellValue;
  setCell(sheet: string, address: string, input: string): void;
  setCellValue(sheet: string, address: string, value: number | boolean | string): void;
  getValue(sheet: string, address: string): CalcCellValue;
  recalculate(): { evaluated?: string[]; cycleCells?: string[]; steps?: number };
  free?(): void;
}

export type CalculationWorkbookFactory = () => CalculationWorkbook;

export const DEFAULT_RECALC_MAX_CELLS = 50000;

export interface RecalculateOptions {
  maxCells?: number;
}

export type WorkbookRecalculationResult =
  | {
      status: "calculated" | "partial";
      sheets: Map<string, Map<string, WorkbookCell>>;
      evaluated: number;
      cycleCells: string[];
      steps: number;
      skippedCells: number;
    }
  | { status: "too_large"; cellCount: number; maxCells: number }
  | { status: "unavailable"; reason: "engine_create_failed" | "sheet_rejected" | "evaluation_failed" };

function scalar(cell: CalcCellValue | undefined): WorkbookCell {
  if (!cell || cell.kind === "blank") return {};
  if (cell.kind === "number" || cell.kind === "boolean" || cell.kind === "text") {
    return Number.isFinite(cell.value) || typeof cell.value !== "number" ? { value: cell.value } : {};
  }
  if (cell.kind === "error") return { value: cell.code, error: true };
  const first = cell.values?.[0]?.[0];
  return scalar(first ?? { kind: "error", code: "#SPILL!" });
}

/** Create a factory from the calc-wasm JS module shape without importing it here. */
export function createWasmWorkbookFactory(module: {
  WasmWorkbook: { new (): CalculationWorkbook; empty?: () => CalculationWorkbook };
}): CalculationWorkbookFactory {
  return () => {
    if (typeof module.WasmWorkbook.empty !== "function") throw new Error("snapshot-capable WASM adapter required");
    return module.WasmWorkbook.empty();
  };
}

/**
 * Evaluate all cells in the plain workbook model.
 *
 * Formula text is passed without network or host-side effects. Cells the engine
 * rejects keep their cached values in the consumer's projection and make the
 * result `partial`; a full engine/sheet failure is reported without upstream
 * messages so paths, engine diagnostics and workbook contents do not leak.
 */
export function recalculateWorkbook(
  workbook: Workbook,
  createWorkbook: CalculationWorkbookFactory,
  options: RecalculateOptions = {},
): WorkbookRecalculationResult {
  const maxCells = options.maxCells ?? DEFAULT_RECALC_MAX_CELLS;
  let cellCount = 0;
  for (const sheet of workbook.sheets) cellCount += sheet.cells.size;
  if (cellCount > maxCells) return { status: "too_large", cellCount, maxCells };

  // The adapter cannot represent literal error cells in the engine. Do not calculate incorrect dependent values.
  if (workbook.sheets.some(sheet => [...sheet.cells.values()].some(cell => cell.error && !cell.formula))) {
    return { status: "unavailable", reason: "evaluation_failed" };
  }
  let calc: CalculationWorkbook;
  try {
    calc = createWorkbook();
  } catch {
    return { status: "unavailable", reason: "engine_create_failed" };
  }

  try {
    const sheets = workbook.sheets.map(model => ({ model, name: model.name }));
    if (typeof calc.getCalculatedValue !== "function" || typeof calc.sheetNames !== "function") {
      return { status: "unavailable", reason: "evaluation_failed" };
    }
    try {
      const expected = sheets.map(sheet => sheet.name);
      if (new Set(expected).size !== expected.length) return { status: "unavailable", reason: "sheet_rejected" };
      const existing = calc.sheetNames();
      if (existing.length > expected.length || existing.some((name, index) => name !== expected[index])) {
        return { status: "unavailable", reason: "sheet_rejected" };
      }
      for (const name of expected.slice(existing.length)) calc.addSheet(name);
      const actual = calc.sheetNames();
      if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
        return { status: "unavailable", reason: "sheet_rejected" };
      }
    } catch {
      return { status: "unavailable", reason: "sheet_rejected" };
    }

    let skippedCells = 0;
    const rejected = new Map<string, Set<string>>();
    const cached = (cell: WorkbookCell): WorkbookCell => ({ ...(cell.value !== undefined ? { value: cell.value } : {}), ...(cell.error ? { error: true } : {}) });
    for (const { model: sheet, name } of sheets) {
      for (const [ref, cell] of sheet.cells) {
        try {
          if (cell.formula !== undefined && cell.formula !== "") calc.setCell(name, ref, `=${cell.formula}`);
          else if (typeof cell.value === "number" || typeof cell.value === "boolean" || typeof cell.value === "string") {
            calc.setCellValue(name, ref, cell.value);
          }
        } catch {
          skippedCells += 1;
          const refs = rejected.get(name) ?? new Set<string>();
          refs.add(ref);
          rejected.set(name, refs);
        }
      }
    }

    let report: { evaluated?: string[]; cycleCells?: string[]; steps?: number };
    try {
      report = calc.recalculate();
    } catch {
      return { status: "unavailable", reason: "evaluation_failed" };
    }

    const bySheet = new Map<string, Map<string, WorkbookCell>>();
    for (const { model: sheet, name } of sheets) {
      const values = new Map<string, WorkbookCell>();
      for (const [ref, cell] of sheet.cells) {
        if (rejected.get(name)?.has(ref)) {
          values.set(ref, cached(cell));
          continue;
        }
        try {
          values.set(ref, scalar(calc.getCalculatedValue(name, ref)));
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
      evaluated: report.evaluated?.length ?? 0,
      cycleCells: report.cycleCells ?? [],
      steps: report.steps ?? 0,
      skippedCells,
    };
  } finally {
    try {
      calc.free?.();
    } catch {
      // WASM teardown failure must not replace the calculation result.
    }
  }
}
