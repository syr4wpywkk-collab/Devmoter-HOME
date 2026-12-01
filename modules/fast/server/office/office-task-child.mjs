// Isolated child-process entrypoint for Office tasks.
// Disables global fetch to enforce the no-network evaluation contract,
// executes a single requested task, and returns the result over IPC.
import { recalcWorkbookInProcess } from "./calc.mjs";
import {
  parsePdfInProcess,
  buildPdfInProcess,
  applyPdfOpInProcess,
} from "./pdf-model.mjs";

// Enforce no-network contract inside the Office worker.
globalThis.fetch = () => {
  throw Object.assign(new Error("Network access is disabled in Office worker."), {
    code: "OFFICE_WORKER_NETWORK_DISABLED",
  });
};

function deserializeWorkbook(serialized) {
  return {
    ...serialized,
    sheets: serialized.sheets.map((sheet) => ({
      ...sheet,
      cells: new Map(sheet.cells),
    })),
  };
}

function serializeCalcResult(result) {
  if (!result || !result.sheets) return result;
  return {
    ...result,
    sheets: [...result.sheets.entries()].map(([sheetName, cells]) => [
      sheetName,
      [...cells.entries()],
    ]),
  };
}

async function handleTask(task, payload) {
  switch (task) {
    case "calc:recalc": {
      const workbook = deserializeWorkbook(payload.workbook);
      const result = await recalcWorkbookInProcess(workbook);
      return serializeCalcResult(result);
    }
    case "pdf:parse": {
      const bytes = Buffer.from(payload.bytesBase64, "base64");
      return await parsePdfInProcess(bytes);
    }
    case "pdf:build": {
      const bytes = await buildPdfInProcess(payload);
      return { bytesBase64: Buffer.from(bytes).toString("base64") };
    }
    case "pdf:apply": {
      const bytes = Buffer.from(payload.bytesBase64, "base64");
      const out = await applyPdfOpInProcess(bytes, payload.op);
      return { bytesBase64: Buffer.from(out).toString("base64") };
    }
    default:
      throw Object.assign(new Error(`Unknown Office task: ${task}`), {
        status: 400,
        code: "OFFICE_TASK_UNKNOWN",
      });
  }
}

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  try {
    const result = await handleTask(msg.task, msg.payload);
    process.send?.({ ok: true, result });
  } catch (err) {
    process.send?.({
      ok: false,
      error: {
        message: err?.message || "Office task failed.",
        status: err?.status,
        code: err?.code,
      },
    });
  } finally {
    process.exit(0);
  }
});
