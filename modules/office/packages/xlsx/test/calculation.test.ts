import { describe, expect, it } from "vitest";
import { recalculateWorkbook, type CalculationWorkbook } from "../src/calculation.js";
import type { Workbook } from "../src/model.js";

class MockWorkbook implements CalculationWorkbook {
  sheets = new Map<string, Map<string, unknown>>();
  freed = false;
  failSetCell = false;
  failGetValue = false;
  constructor() {
    this.sheets.set("Sheet1", new Map());
  }
  sheetNames(): string[] { return [...this.sheets.keys()]; }
  getCalculatedValue(sheet: string, address: string) {
    if (this.failGetValue) throw new Error("read failed");
    return this.getValue(sheet, address);
  }
  addSheet(name: string): void {
    if (this.sheets.has(name)) throw new Error("duplicate");
    this.sheets.set(name, new Map());
  }
  setCell(sheet: string, address: string, input: string): void {
    if (this.failSetCell) throw new Error("bad formula");
    this.sheets.get(sheet)?.set(address, input);
  }
  setCellValue(sheet: string, address: string, value: number | boolean | string): void {
    this.sheets.get(sheet)?.set(address, value);
  }
  getValue(sheet: string, address: string) {
    const value = this.sheets.get(sheet)?.get(address);
    if (value === "=B1*2") return { kind: "number" as const, value: 84 };
    if (typeof value === "number") return { kind: "number" as const, value };
    if (typeof value === "boolean") return { kind: "boolean" as const, value };
    if (typeof value === "string") return { kind: "text" as const, value };
    return { kind: "blank" as const };
  }
  recalculate() {
    return { evaluated: ["B2"], cycleCells: [], steps: 1 };
  }
  free(): void {
    this.freed = true;
  }
}

const workbook: Workbook = {
  sheets: [
    {
      name: "Sheet1",
      cells: new Map([
        ["B1", { value: 42 }],
        ["B2", { formula: "B1*2", value: 84 }],
      ]),
    },
  ],
};

describe("recalculateWorkbook", () => {
  it("evaluates through a consumer-supplied local engine adapter and frees it", () => {
    let mock: MockWorkbook | undefined;
    const result = recalculateWorkbook(workbook, () => (mock = new MockWorkbook()));
    expect(result.status).toBe("calculated");
    if (result.status === "calculated") {
      expect(result.sheets.get("Sheet1")?.get("B2")).toEqual({ value: 84 });
      expect(result.evaluated).toBe(1);
    }
    expect(mock?.freed).toBe(true);
  });

  it("reports partial calculation when the engine rejects a cell", () => {
    const result = recalculateWorkbook(workbook, () => {
      const mock = new MockWorkbook();
      mock.failSetCell = true;
      return mock;
    });
    expect(result.status).toBe("partial");
    if (result.status === "partial") {
      expect(result.skippedCells).toBe(1);
      expect(result.sheets.get("Sheet1")?.get("B2")).toEqual({ value: 84 });
    }
  });

  it("does not construct the engine over the cell limit", () => {
    let created = false;
    const result = recalculateWorkbook(workbook, () => {
      created = true;
      return new MockWorkbook();
    }, { maxCells: 1 });
    expect(result).toEqual({ status: "too_large", cellCount: 2, maxCells: 1 });
    expect(created).toBe(false);
  });

  it("fails closed without upstream details when engine construction fails", () => {
    const result = recalculateWorkbook(workbook, () => {
      throw new Error("private engine detail");
    });
    expect(result).toEqual({ status: "unavailable", reason: "engine_create_failed" });
    expect(JSON.stringify(result)).not.toContain("private engine detail");
  });
});

it("rejects extra default sheets and preserves source order using an empty adapter", () => {
  const data: Workbook = { sheets: [{ name: "Data", cells: new Map() }, { name: "Sheet1", cells: new Map() }] };
  expect(recalculateWorkbook(data, () => new MockWorkbook())).toEqual({ status: "unavailable", reason: "sheet_rejected" });
  const mock = new MockWorkbook();
  mock.sheets.clear();
  const result = recalculateWorkbook(data, () => mock);
  expect(result.status).toBe("calculated");
  expect(mock.sheetNames()).toEqual(["Data", "Sheet1"]);
});
it("preserves cached values on snapshot read errors and refuses literal error cells", () => {
  const mock = new MockWorkbook();
  mock.failGetValue = true;
  const result = recalculateWorkbook(workbook, () => mock);
  expect(result.status).toBe("partial");
  if (result.status === "partial") expect(result.sheets.get("Sheet1")?.get("B2")).toEqual({ value: 84 });
  const errors: Workbook = { sheets: [{ name: "Sheet1", cells: new Map([["A1", { value: "#N/A", error: true }]]) }] };
  expect(recalculateWorkbook(errors, () => new MockWorkbook())).toEqual({ status: "unavailable", reason: "evaluation_failed" });
});
