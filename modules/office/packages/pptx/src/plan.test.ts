import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { planToSpec, renderPlan, type DeckPlan } from "./plan.js";
import { deckPlanSchema, parsePlan, validatePlan } from "./plan-schema.js";
import { loadPptx, slidePartPaths, readPart } from "./internal/zip.js";

import schoolPlan from "./__fixtures__/plan-school-research.json";
import productPlan from "./__fixtures__/plan-product-intro.json";
import studyPlan from "./__fixtures__/plan-study-summary.json";

const here = dirname(fileURLToPath(import.meta.url));

const FIXTURES: Array<{ name: string; file: string; plan: unknown }> = [
  { name: "school research report", file: "plan-school-research.json", plan: schoolPlan },
  { name: "product introduction", file: "plan-product-intro.json", plan: productPlan },
  { name: "study summary", file: "plan-study-summary.json", plan: studyPlan },
];

async function slideXmls(pptx: Uint8Array): Promise<string[]> {
  const zip = await loadPptx(pptx);
  const paths = slidePartPaths(zip);
  return Promise.all(paths.map((p) => readPart(zip, p)));
}

describe("plan-schema", () => {
  it("embedded schema matches the canonical plan-schema.json file", () => {
    const onDisk = JSON.parse(readFileSync(join(here, "plan-schema.json"), "utf8"));
    expect(deckPlanSchema).toEqual(onDisk);
  });

  it("rejects non-objects and missing required fields with {path, message} errors", () => {
    expect(validatePlan(42).valid).toBe(false);
    const res = validatePlan({ title: "x", slides: [{ heading: "h" }] });
    expect(res.valid).toBe(false);
    expect(res.errors[0]).toHaveProperty("path");
    expect(res.errors[0]).toHaveProperty("message");
    expect(res.errors.some((e) => e.path === "/slides/0/intent")).toBe(true);
  });

  it("rejects bad enum values, extra properties, and empty slides", () => {
    expect(
      validatePlan({ title: "t", slides: [{ intent: "bogus", heading: "h" }] }).valid,
    ).toBe(false);
    expect(
      validatePlan({ title: "t", slides: [{ intent: "title", heading: "h", wat: 1 }] }).valid,
    ).toBe(false);
    expect(validatePlan({ title: "t", slides: [] }).valid).toBe(false);
    expect(validatePlan({ title: "t", slides: [{ intent: "title", heading: "" }] }).valid).toBe(
      false,
    );
  });

  it("parsePlan returns the typed plan when valid and null otherwise", () => {
    expect(parsePlan(schoolPlan)).not.toBeNull();
    expect(parsePlan({ nope: true })).toBeNull();
  });
});

describe("planToSpec", () => {
  it("maps intents onto spec kinds (data prefers chart, comparison prefers table)", () => {
    const spec = planToSpec(schoolPlan as DeckPlan);
    expect(spec.slides.map((s) => s.kind)).toEqual([
      "title",
      "bullets",
      "bullets",
      "chart",
      "bullets",
      "closing",
    ]);
    const product = planToSpec(productPlan as DeckPlan);
    expect(product.slides.map((s) => s.kind)).toEqual([
      "title",
      "bullets",
      "table",
      "chart",
      "closing",
    ]);
  });

  it("falls back to table then bullets when a data chart is malformed/absent", () => {
    const withTable = planToSpec({
      title: "t",
      slides: [
        {
          intent: "data",
          heading: "h",
          chart: {
            kind: "bar",
            labels: ["a", "b"],
            series: [{ name: "s", values: [1] }], // wrong length -> not renderable
          },
          table: { header: ["k"], rows: [["v"]] },
        },
        { intent: "data", heading: "h2" },
        { intent: "comparison", heading: "h3" },
      ],
    });
    expect(withTable.slides.map((s) => s.kind)).toEqual(["table", "bullets", "bullets"]);
  });
});

describe.each(FIXTURES)("fixture: $name", ({ file, plan }) => {
  it("validates against the DeckPlan schema", () => {
    const res = validatePlan(plan);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
    // The on-disk JSON is what agents actually produce.
    expect(parsePlan(JSON.parse(readFileSync(join(here, "__fixtures__", file), "utf8")))).not.toBeNull();
  });

  it("renders to a .pptx that re-opens with the expected slide count and headings", async () => {
    const typed = plan as DeckPlan;
    const bytes = await renderPlan(typed);
    expect(bytes.length).toBeGreaterThan(0);

    const zip = await loadPptx(bytes);
    expect(slidePartPaths(zip)).toHaveLength(typed.slides.length);

    const xmls = await slideXmls(bytes);
    // pptxgenjs XML-escapes text; check each heading survives the round trip.
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    typed.slides.forEach((s, i) => {
      expect(xmls[i]).toContain(esc(s.heading));
    });
  });

  it("writes speaker notes into notesSlide parts when present", async () => {
    const typed = plan as DeckPlan;
    if (!typed.slides.some((s) => s.notes)) return;
    const zip = await loadPptx(await renderPlan(typed));
    const notesParts = Object.keys(zip.files).filter((p) =>
      /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(p),
    );
    expect(notesParts.length).toBeGreaterThanOrEqual(
      typed.slides.filter((s) => s.notes).length,
    );
    const allNotes = (
      await Promise.all(notesParts.map((p) => readPart(zip, p)))
    ).join("");
    for (const s of typed.slides) {
      if (s.notes) {
        const esc = s.notes.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        expect(allNotes).toContain(esc);
      }
    }
  });
});
