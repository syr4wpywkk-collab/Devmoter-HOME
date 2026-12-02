import test from "node:test";
import assert from "node:assert/strict";
import { recalcWorkbook } from "../server/office/calc.mjs";
import { parsePdf, buildPdf } from "../server/office/pdf-model.mjs";
import { runOfficeTask } from "../server/office/office-task.mjs";

test("recalcWorkbook cancels cleanly via AbortSignal in worker mode", async () => {
  const controller = new AbortController();
  controller.abort();
  const workbook = {
    sheets: [{ name: "Sheet1", cells: new Map([["A1", { v: 1 }]]) }],
  };
  const result = await recalcWorkbook(workbook, { signal: controller.signal });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "cancelled");
});

test("recalcWorkbook fails closed on timeout in worker mode", async () => {
  const workbook = {
    sheets: [{ name: "Sheet1", cells: new Map([["A1", { v: 1 }]]) }],
  };
  const result = await recalcWorkbook(workbook, { timeoutMs: 1 });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "timeout");
});

test("parsePdf and buildPdf cancel cleanly via AbortSignal in worker mode", async () => {
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => parsePdf(new Uint8Array([1, 2, 3]), { signal: controller.signal }),
    (err) => err?.status === 499,
  );

  await assert.rejects(
    () =>
      buildPdf(
        { title: "Test", pages: [[{ text: "Hello", size: 12 }]] },
        { signal: controller.signal },
      ),
    (err) => err?.status === 499,
  );
});

test("runOfficeTask rejects unknown tasks with OFFICE_TASK_UNKNOWN", async () => {
  await assert.rejects(
    () => runOfficeTask("unknown:task", {}),
    (err) => err?.code === "OFFICE_TASK_UNKNOWN" && err?.status === 400,
  );
});
