// Smoke verification for FAST's local Office execution paths. This is not a
// release check: it reports whether the embedded calc artifact implements the
// canonical WASM boundary and fails if the legacy fallback cannot calculate a
// minimal workbook or the canonical OOXML safety boundary cannot be loaded.
import { loadCalcEngine } from "../server/office/calc-engine.mjs";
import { probeCalcEngine, recalcWorkbook } from "../server/office/calc.mjs";
import { assertZipWithinLimits, assertXmlWithinLimits } from "../server/office/canonical-ooxml.mjs";

const calc = loadCalcEngine();
const wasmInterface = probeCalcEngine(calc);
const canonical = Object.values(wasmInterface).every(Boolean);
const workbook = {
  sheets: [
    { name: "Sheet1", cells: new Map([
      ["A1", { value: 2 }],
      ["A2", { formula: "A1*2", value: 0 }],
    ]) },
  ],
};
const result = await recalcWorkbook(workbook);
const value = result.sheets?.get("Sheet1")?.get("A2")?.value;
const report = {
  calcArtifact: canonical ? "canonical" : "legacy",
  wasmInterface,
  calculationStatus: result.status,
  calculationEngine: result.engineInterface,
  canonicalOoxmlBoundary: typeof assertZipWithinLimits === "function" && typeof assertXmlWithinLimits === "function",
};
console.log(JSON.stringify(report, null, 2));

if (result.status !== "calculated" || value !== 4) {
  console.error("office path verification failed: minimal workbook did not calculate to 4");
  process.exit(1);
}
if (!report.canonicalOoxmlBoundary) {
  console.error("office path verification failed: canonical OOXML safety boundary is unavailable");
  process.exit(1);
}
if (!canonical) {
  console.error("office path verification warning: bundled calc artifact is legacy; rebuild it from modules/math-engine");
}
