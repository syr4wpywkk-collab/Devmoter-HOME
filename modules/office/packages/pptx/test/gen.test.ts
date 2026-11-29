import { describe, it, expect } from "vitest";
import { loadPptx, slidePartPaths, readPart } from "../src/internal/zip.js";
import { renderDeck } from "../src/render.js";
import { validateSpec } from "../src/validate.js";
import { DeckSpec } from "../src/spec.js";

// 1x1 red PNG generated for tests (kept inline so no binary is committed).
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function renderAndOpen(spec: DeckSpec) {
  const bytes = await renderDeck(spec);
  expect(bytes).toBeInstanceOf(Uint8Array);
  expect(bytes.length).toBeGreaterThan(0);
  return loadPptx(bytes);
}

async function firstSlideXml(spec: DeckSpec): Promise<string> {
  const zip = await renderAndOpen(spec);
  const paths = slidePartPaths(zip);
  expect(paths.length).toBeGreaterThan(0);
  return readPart(zip, paths[0]);
}

describe("renderDeck — slide kinds", () => {
  it("renders a title slide with title and subtitle text", async () => {
    const xml = await firstSlideXml({
      slides: [{ type: "title", title: "Hello Deck", subtitle: "Quarterly Update" }],
    });
    expect(xml).toContain("Hello Deck");
    expect(xml).toContain("Quarterly Update");
  });

  it("renders a section slide", async () => {
    const xml = await firstSlideXml({
      slides: [{ type: "section", title: "Part Two" }],
    });
    expect(xml).toContain("Part Two");
  });

  it("renders a bullets slide with nested levels", async () => {
    const xml = await firstSlideXml({
      slides: [
        {
          type: "bullets",
          title: "Agenda",
          items: ["Top item", { text: "Nested item", level: 1 }],
        },
      ],
    });
    expect(xml).toContain("Agenda");
    expect(xml).toContain("Top item");
    expect(xml).toContain("Nested item");
  });

  it("renders a text slide with paragraphs", async () => {
    const xml = await firstSlideXml({
      slides: [
        { type: "text", title: "Notes", paragraphs: ["First para.", "Second para."] },
      ],
    });
    expect(xml).toContain("First para.");
    expect(xml).toContain("Second para.");
  });

  it("renders an image slide with media part, alt text and caption", async () => {
    const zip = await renderAndOpen({
      slides: [
        {
          type: "image",
          src: { dataBase64: PNG_1X1, type: "png" },
          caption: "A red pixel",
          alt: "one red pixel",
        },
      ],
    });
    const media = Object.keys(zip.files).filter((p) => p.startsWith("ppt/media/"));
    expect(media.length).toBeGreaterThan(0);
    const xml = await readPart(zip, slidePartPaths(zip)[0]);
    expect(xml).toContain("one red pixel");
    expect(xml).toContain("A red pixel");
  });

  it("renders a table slide with header and rows", async () => {
    const xml = await firstSlideXml({
      slides: [
        {
          type: "table",
          title: "Numbers",
          header: ["Name", "Value"],
          rows: [["alpha", "1"], ["beta", "2"]],
        },
      ],
    });
    expect(xml).toContain("Name");
    expect(xml).toContain("alpha");
    expect(xml).toContain("beta");
  });

  it.each(["bar", "line", "pie"] as const)("renders a %s chart slide", async (kind) => {
    const zip = await renderAndOpen({
      slides: [
        {
          type: "chart",
          kind,
          title: `${kind} chart`,
          labels: ["A", "B", "C"],
          series: [{ name: "s1", values: [1, 2, 3] }],
        },
      ],
    });
    const charts = Object.keys(zip.files).filter((p) =>
      /^ppt\/charts\/chart\d+\.xml$/.test(p),
    );
    expect(charts.length).toBe(1);
    const xml = await readPart(zip, charts[0]);
    const tag = kind === "bar" ? "barChart" : kind === "line" ? "lineChart" : "pieChart";
    expect(xml).toContain(tag);
  });

  it("produces one slide part per slide in the spec", async () => {
    const zip = await renderAndOpen({
      slides: [
        { type: "title", title: "T" },
        { type: "section", title: "S" },
        { type: "text", paragraphs: ["p"] },
      ],
    });
    expect(slidePartPaths(zip)).toEqual([
      "ppt/slides/slide1.xml",
      "ppt/slides/slide2.xml",
      "ppt/slides/slide3.xml",
    ]);
  });

  it("respects theme colors and 4:3 size", async () => {
    const zip = await renderAndOpen({
      size: "4:3",
      theme: { primary: "112233", background: "FFEE00" },
      slides: [{ type: "title", title: "Themed" }],
    });
    const xml = await readPart(zip, slidePartPaths(zip)[0]);
    expect(xml).toContain("112233");
    const bg = await readPart(zip, "ppt/slides/slide1.xml");
    expect(bg).toContain("FFEE00");
    const pres = await readPart(zip, "ppt/presentation.xml");
    // 4:3 = 10" x 7.5" => 9144000 x 6858000 EMU
    expect(pres).toContain('cx="9144000"');
    expect(pres).toContain('cy="6858000"');
  });

  it("writes meta.title and meta.author into core properties", async () => {
    const zip = await renderAndOpen({
      meta: { title: "My Deck", author: "Ada" },
      slides: [{ type: "section", title: "S" }],
    });
    const core = await readPart(zip, "docProps/core.xml");
    expect(core).toContain("My Deck");
    expect(core).toContain("Ada");
  });
});

describe("validateSpec", () => {
  it("accepts a valid spec", () => {
    const r = validateSpec({
      slides: [{ type: "bullets", items: ["a", { text: "b", level: 2 }] }],
    });
    expect(r.ok).toBe(true);
  });

  it("rejects a missing slides array", () => {
    const r = validateSpec({});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0].path).toBe("slides");
  });

  it("rejects an unknown slide type with a precise path", () => {
    const r = validateSpec({ slides: [{ type: "mystery" }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some((e) => e.path === "slides[0].type")).toBe(true);
  });

  it("rejects a chart whose series length differs from labels", () => {
    const r = validateSpec({
      slides: [
        {
          type: "chart",
          kind: "bar",
          labels: ["a", "b"],
          series: [{ name: "x", values: [1, 2, 3] }],
        },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.errors.some((e) => e.path === "slides[0].series[0].values")).toBe(true);
  });

  it("rejects a malformed bullet item", () => {
    const r = validateSpec({
      slides: [{ type: "bullets", items: [{ text: "x", level: -1 }] }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.errors.some((e) => e.path === "slides[0].items[0].level")).toBe(true);
  });

  it("rejects a table row wider than the header", () => {
    const r = validateSpec({
      slides: [
        { type: "table", header: ["a", "b"], rows: [["1", "2", "3"]] },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some((e) => e.path === "slides[0].rows[0]")).toBe(true);
  });

  it("rejects an image with a bad src.type", () => {
    const r = validateSpec({
      slides: [
        { type: "image", src: { dataBase64: PNG_1X1, type: "gif" }, alt: "x" },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.errors.some((e) => e.path === "slides[0].src.type")).toBe(true);
  });
});

describe("renderDeck — invalid specs", () => {
  it("throws with validation error paths for an invalid spec", async () => {
    await expect(
      renderDeck({ slides: [{ type: "chart", kind: "donut" } as never] }),
    ).rejects.toThrow(/slides\[0\]\.kind/);
  });
});
