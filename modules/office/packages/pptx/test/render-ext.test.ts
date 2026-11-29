import { describe, expect, it } from "vitest";
import { renderExtDeck, type ExtDeckSpec } from "../src/render-ext.js";
import { loadPptx, readPart, slidePartPaths } from "../src/internal/zip.js";

const EMU = 914400;

async function unzip(spec: ExtDeckSpec) {
  const bytes = await renderExtDeck(spec);
  return loadPptx(bytes);
}

describe("renderExtDeck", () => {
  it("renders a valid pptx with the right number of slides", async () => {
    const zip = await unzip({
      slides: [
        { kind: "title", title: "Hello", subtitle: "World" },
        { kind: "bullets", title: "Pts", bullets: ["a", "b"] },
      ],
    });
    expect(slidePartPaths(zip)).toEqual([
      "ppt/slides/slide1.xml",
      "ppt/slides/slide2.xml",
    ]);
  });

  it("writes speaker notes into the notesSlide XML part", async () => {
    const zip = await unzip({
      slides: [
        { kind: "bullets", bullets: ["x"], notes: "remember the milk" },
      ],
    });
    const notes = await readPart(zip, "ppt/notesSlides/notesSlide1.xml");
    expect(notes).toContain("remember the milk");
  });

  it("emits hyperlink relationships for bullet items with url", async () => {
    const zip = await unzip({
      slides: [
        {
          kind: "bullets",
          bullets: [{ text: "click me", url: "https://example.com/x" }],
        },
      ],
    });
    const rels = await readPart(zip, "ppt/slides/_rels/slide1.xml.rels");
    expect(rels).toContain("https://example.com/x");
    expect(rels).toContain("hyperlink");
    const slide = await readPart(zip, "ppt/slides/slide1.xml");
    expect(slide).toContain("hlinkClick");
  });

  it("renders rect and roundRect shapes with correct geometry and EMU offsets", async () => {
    const zip = await unzip({
      slides: [
        {
          kind: "shapes",
          shapes: [
            { kind: "rect", x: 1, y: 1, w: 2, h: 1, fill: { color: "FF0000" } },
            { kind: "roundRect", x: 4, y: 1, w: 2, h: 1 },
          ],
        },
      ],
    });
    const xml = await readPart(zip, "ppt/slides/slide1.xml");
    expect(xml).toContain('prstGeom prst="rect"');
    expect(xml).toContain('prstGeom prst="roundRect"');
    expect(xml).toContain(`x="${1 * EMU}" y="${1 * EMU}"`);
    expect(xml).toContain(`cx="${2 * EMU}" cy="${1 * EMU}"`);
    expect(xml).toContain("FF0000");
  });

  it("maps 'oval' to ellipse and 'line' to a line connector", async () => {
    const zip = await unzip({
      slides: [
        {
          kind: "shapes",
          shapes: [
            { kind: "oval", x: 0, y: 0, w: 1, h: 1 },
            { kind: "line", x: 0, y: 2, w: 3, h: 0, line: { color: "00FF00" } },
          ],
        },
      ],
    });
    const xml = await readPart(zip, "ppt/slides/slide1.xml");
    expect(xml).toContain('prstGeom prst="ellipse"');
    expect(xml).toContain('prst="line"');
    expect(xml).toContain("00FF00");
  });

  it("overlays centered text inside shapes", async () => {
    const zip = await unzip({
      slides: [
        {
          kind: "shapes",
          shapes: [{ kind: "rect", x: 1, y: 1, w: 2, h: 1, text: "inside" }],
        },
      ],
    });
    const xml = await readPart(zip, "ppt/slides/slide1.xml");
    expect(xml).toContain("inside");
  });

  it("applies a slide master via slide layout and renders master background", async () => {
    const zip = await unzip({
      masters: [{ name: "corp", background: "112233" }],
      slides: [{ kind: "title", title: "T", master: "corp" }],
    });
    const masters = Object.keys(zip.files).filter((p) =>
      /^ppt\/slideMasters\/slideMaster\d+\.xml$/.test(p),
    );
    expect(masters.length).toBeGreaterThan(0);
    // slide1 -> its layout -> must belong to the master chain.
    // PptxGenJS stamps master background/objects onto the slideLayout part.
    const rels = await readPart(zip, "ppt/slides/_rels/slide1.xml.rels");
    const layoutTarget = rels.match(/slideLayouts\/(slideLayout\d+\.xml)/)![1];
    const layoutXml = await readPart(zip, `ppt/slideLayouts/${layoutTarget}`);
    expect(layoutXml).toContain("112233");
    const layoutRels = await readPart(
      zip,
      `ppt/slideLayouts/_rels/${layoutTarget}.rels`,
    );
    expect(layoutRels).toContain("slideMaster");
  });

  it("puts footer text and slide-number field on the master", async () => {
    const zip = await unzip({
      masters: [{ name: "m", footerText: "Confidential", slideNumber: true }],
      slides: [{ kind: "bullets", bullets: ["x"], master: "m" }],
    });
    // Footer text object is stamped on the layout; the slide-number field
    // lands on the slideMaster itself.
    const rels = await readPart(zip, "ppt/slides/_rels/slide1.xml.rels");
    const layoutTarget = rels.match(/slideLayouts\/(slideLayout\d+\.xml)/)![1];
    const layoutXml = await readPart(zip, `ppt/slideLayouts/${layoutTarget}`);
    expect(layoutXml).toContain("Confidential");
    const master = await readPart(zip, "ppt/slideMasters/slideMaster1.xml");
    expect(master).toContain("slidenum");
  });

  it("renders twoColumn slides with both columns", async () => {
    const zip = await unzip({
      slides: [
        { kind: "twoColumn", title: "Two", left: ["l1"], right: ["r1"] },
      ],
    });
    const xml = await readPart(zip, "ppt/slides/slide1.xml");
    expect(xml).toContain("l1");
    expect(xml).toContain("r1");
    expect(xml).toContain("Two");
  });

  it("renders quote slides with attribution", async () => {
    const zip = await unzip({
      slides: [
        { kind: "quote", text: "to be or not", attribution: "Hamlet" },
      ],
    });
    const xml = await readPart(zip, "ppt/slides/slide1.xml");
    expect(xml).toContain("to be or not");
    expect(xml).toContain("Hamlet");
  });

  it("renders hyperlinks in twoColumn bullet items too", async () => {
    const zip = await unzip({
      slides: [
        {
          kind: "twoColumn",
          left: [{ text: "L", url: "https://a.example" }],
          right: [{ text: "R", url: "https://b.example" }],
        },
      ],
    });
    const rels = await readPart(zip, "ppt/slides/_rels/slide1.xml.rels");
    expect(rels).toContain("https://a.example");
    expect(rels).toContain("https://b.example");
  });

  it("slides without a master still render", async () => {
    const zip = await unzip({
      slides: [{ kind: "quote", text: "q" }],
    });
    const xml = await readPart(zip, "ppt/slides/slide1.xml");
    expect(xml).toContain("q");
  });
});
