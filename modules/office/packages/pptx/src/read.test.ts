import { describe, expect, it } from "vitest";
import PptxGenJS from "pptxgenjs";
import JSZip from "jszip";
import { readOutline } from "./read.js";
import { savePptx } from "./internal/zip.js";

const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function buildDeck(fn: (pptx: PptxGenJS) => void): Promise<Uint8Array> {
  const pptx = new PptxGenJS();
  fn(pptx);
  return (await pptx.write({ outputType: "uint8array" })) as Uint8Array;
}

describe("readOutline (pptxgenjs round-trip)", () => {
  it("reports slideCount and slide indexes", async () => {
    const data = await buildDeck((p) => {
      p.addSlide();
      p.addSlide();
      p.addSlide();
    });
    const outline = await readOutline(data);
    expect(outline.slideCount).toBe(3);
    expect(outline.slides.map((s) => s.index)).toEqual([0, 1, 2]);
  });

  it("reports slide size in EMU from presentation.xml", async () => {
    const data = await buildDeck((p) => {
      p.defineLayout({ name: "CUSTOM", width: 10, height: 5 });
      p.layout = "CUSTOM";
      p.addSlide();
    });
    const outline = await readOutline(data);
    // 1 inch = 914400 EMU
    expect(outline.size).toEqual({ wEmu: 9144000, hEmu: 4572000 });
  });

  it("round-trips text with runs joined and shape names", async () => {
    const data = await buildDeck((p) => {
      const s = p.addSlide();
      s.addText(
        [
          { text: "Hello ", options: {} },
          { text: "World", options: { bold: true } },
        ],
        { x: 1, y: 1, w: 4, h: 1 },
      );
    });
    const outline = await readOutline(data);
    expect(outline.slides[0].texts).toHaveLength(1);
    expect(outline.slides[0].texts[0].text).toBe("Hello World");
    expect(outline.slides[0].texts[0].shapeName).toBeTruthy();
  });

  it("preserves document order of multiple text shapes", async () => {
    const data = await buildDeck((p) => {
      const s = p.addSlide();
      s.addText("first", { x: 1, y: 1, w: 2, h: 0.5 });
      s.addText("second", { x: 1, y: 2, w: 2, h: 0.5 });
      s.addText("third", { x: 1, y: 3, w: 2, h: 0.5 });
    });
    const outline = await readOutline(data);
    expect(outline.slides[0].texts.map((t) => t.text)).toEqual([
      "first",
      "second",
      "third",
    ]);
  });

  it("round-trips tables as rows of cell strings", async () => {
    const data = await buildDeck((p) => {
      const s = p.addSlide();
      s.addTable(
        [
          [{ text: "A1" }, { text: "B1" }],
          [{ text: "A2" }, { text: "B2" }],
        ],
        { x: 1, y: 1, w: 4 },
      );
    });
    const outline = await readOutline(data);
    expect(outline.slides[0].tables).toEqual([
      { rows: [["A1", "B1"], ["A2", "B2"]] },
    ]);
  });

  it("round-trips images with part path and content type", async () => {
    const data = await buildDeck((p) => {
      const s = p.addSlide();
      s.addImage({
        data: `image/png;base64,${PNG_1PX}`,
        x: 1,
        y: 1,
        w: 1,
        h: 1,
      });
    });
    const outline = await readOutline(data);
    const images = outline.slides[0].images;
    expect(images).toHaveLength(1);
    expect(images[0].partPath).toMatch(/^ppt\/media\/.+\.png$/);
    expect(images[0].contentType).toBe("image/png");
  });

  it("round-trips speaker notes", async () => {
    const data = await buildDeck((p) => {
      const s = p.addSlide();
      s.addText("slide body", { x: 1, y: 1, w: 2, h: 1 });
      s.addNotes("remember to mention Q3 numbers");
    });
    const outline = await readOutline(data);
    expect(outline.slides[0].notes).toContain(
      "remember to mention Q3 numbers",
    );
  });

  it("leaves notes undefined when a slide has none", async () => {
    const data = await buildDeck((p) => {
      p.addSlide().addText("no notes here", { x: 1, y: 1, w: 2, h: 1 });
    });
    const outline = await readOutline(data);
    expect(outline.slides[0].notes).toBeUndefined();
  });

  it("reports no placeholders for plain text shapes", async () => {
    // pptxgenjs positions text with explicit xfrm offsets; it does not emit
    // <p:ph> on the slide for the `placeholder` option, so placeholders come
    // from hand-authored decks (covered below).
    const data = await buildDeck((p) => {
      const s = p.addSlide();
      s.addText("My Title", { x: 1, y: 1, w: 4, h: 1 });
    });
    const outline = await readOutline(data);
    expect(outline.slides[0].placeholders).toEqual([]);
  });

  it("reports chart part paths without crashing", async () => {
    const data = await buildDeck((p) => {
      const s = p.addSlide();
      s.addChart(p.ChartType.bar, [
        { name: "S", labels: ["a", "b"], values: [1, 2] },
      ]);
    });
    const outline = await readOutline(data);
    expect(outline.slides[0].graphics.length).toBeGreaterThan(0);
    expect(outline.slides[0].graphics[0]).toMatch(/ppt\/charts\//);
  });

  it("handles an empty slide", async () => {
    const data = await buildDeck((p) => {
      p.addSlide();
    });
    const outline = await readOutline(data);
    expect(outline.slides[0].texts).toEqual([]);
    expect(outline.slides[0].tables).toEqual([]);
    expect(outline.slides[0].images).toEqual([]);
  });
});

describe("readOutline (hand-written slide XML)", () => {
  async function minimalDeck(slideXml: string): Promise<Uint8Array> {
    const zip = new JSZip();
    zip.file(
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`,
    );
    zip.file(
      "ppt/presentation.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:sldIdLst><p:sldId id="256" r:id="rId2" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></p:sldIdLst>
</p:presentation>`,
    );
    zip.file("ppt/slides/slide1.xml", slideXml);
    return savePptx(zip);
  }

  it("parses a hand-written table in a graphicFrame", async () => {
    const slide = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:graphicFrame>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
        <a:tbl>
          <a:tr h="370840">
            <a:tc><a:txBody><a:p><a:r><a:t>H1</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>H2</a:t></a:r></a:p></a:txBody></a:tc>
          </a:tr>
          <a:tr h="370840">
            <a:tc><a:txBody><a:p><a:r><a:t>c1</a:t></a:r><a:r><a:t>c2</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p/></a:txBody></a:tc>
          </a:tr>
        </a:tbl>
      </a:graphicData></a:graphic>
    </p:graphicFrame>
  </p:spTree></p:cSld>
</p:sld>`;
    const outline = await readOutline(await minimalDeck(slide));
    expect(outline.slideCount).toBe(1);
    expect(outline.size).toEqual({ wEmu: 12192000, hEmu: 6858000 });
    expect(outline.slides[0].tables).toEqual([
      { rows: [["H1", "H2"], ["c1c2", ""]] },
    ]);
  });

  it("joins runs and reads placeholder types from plain XML", async () => {
    const slide = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Deck </a:t></a:r><a:r><a:t>Title</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>body text</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`;
    const outline = await readOutline(await minimalDeck(slide));
    expect(outline.slides[0].texts).toEqual([
      { shapeName: "Title 1", text: "Deck Title" },
      { shapeName: "Body", text: "body text" },
    ]);
    // ph without a type attribute defaults to "body" per OOXML.
    expect(outline.slides[0].placeholders).toEqual(["title", "body"]);
  });
});
