import { describe, it, expect } from "vitest";
import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";
import {
  replaceText,
  removeSlide,
  duplicateSlide,
  moveSlide,
  addBlankSlide,
  swapImage,
} from "./edit.js";

// 1x1 transparent PNG, generated as a literal to avoid committing binaries.
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function makeDeck(): Promise<Uint8Array> {
  const pptx = new PptxGenJS();
  const s1 = pptx.addSlide();
  s1.addText("Hello world", { x: 0.5, y: 0.5, w: 4, h: 1 });
  s1.addTable([[{ text: "cell alpha" }, { text: "cell beta" }]], {
    x: 0.5,
    y: 2,
    w: 4,
  });
  s1.addNotes("speaker note alpha");
  s1.addImage({ data: `image/png;base64,${PNG_1PX.toString("base64")}`, x: 0, y: 0, w: 1, h: 1 });

  const s2 = pptx.addSlide();
  s2.addText("second slide alpha", { x: 0.5, y: 0.5, w: 4, h: 1 });

  const s3 = pptx.addSlide();
  s3.addText("third slide", { x: 0.5, y: 0.5, w: 4, h: 1 });

  return pptx.write({ outputType: "uint8array" }) as Promise<Uint8Array>;
}

async function partText(zip: JSZip, path: string): Promise<string> {
  const f = zip.file(path);
  if (!f) throw new Error(`missing part ${path}`);
  return f.async("string");
}

async function sldIdCount(zip: JSZip): Promise<number> {
  const pres = await partText(zip, "ppt/presentation.xml");
  return (pres.match(/<p:sldId\b/g) ?? []).length;
}

async function slidePartPaths(zip: JSZip): Promise<string[]> {
  return Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
    .sort();
}

/** rIds in sldIdLst order, mapped to slide part names. */
async function orderedSlides(zip: JSZip): Promise<string[]> {
  const pres = await partText(zip, "ppt/presentation.xml");
  const rels = await partText(zip, "ppt/_rels/presentation.xml.rels");
  const out: string[] = [];
  for (const m of pres.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g)) {
    const rel = rels.match(
      new RegExp(`<Relationship\\b[^>]*Id="${m[1]}"[^>]*Target="([^"]+)"`),
    );
    out.push(rel![1]);
  }
  return out;
}

describe("replaceText", () => {
  it("replaces text in slide runs", async () => {
    const res = await replaceText(await makeDeck(), "Hello", "Hi");
    expect(res.replacements).toBe(1);
    expect(res.skippedSplitRuns).toBe(0);
    const zip = await JSZip.loadAsync(res.data);
    expect(await partText(zip, "ppt/slides/slide1.xml")).toContain("Hi world");
  });

  it("replaces text inside table cells and notes", async () => {
    const res = await replaceText(await makeDeck(), "alpha", "omega");
    // table cell x1, notes x1, slide2 text x1
    expect(res.replacements).toBe(3);
    const zip = await JSZip.loadAsync(res.data);
    expect(await partText(zip, "ppt/slides/slide1.xml")).toContain("cell omega");
    const notes = await partText(zip, "ppt/notesSlides/notesSlide1.xml");
    expect(notes).toContain("speaker note omega");
  });

  it("reports matches split across runs as skippedSplitRuns", async () => {
    const pptx = new PptxGenJS();
    pptx.addSlide().addText(
      [
        { text: "spl" },
        { text: "it text" },
      ],
      { x: 0.5, y: 0.5, w: 4, h: 1 },
    );
    const data = (await pptx.write({ outputType: "uint8array" })) as Uint8Array;
    const res = await replaceText(data, "split text", "joined");
    expect(res.replacements).toBe(0);
    expect(res.skippedSplitRuns).toBe(1);
  });

  it("rejects an empty search string", async () => {
    await expect(replaceText(await makeDeck(), "", "x")).rejects.toThrow(TypeError);
  });
});

describe("removeSlide", () => {
  it("removes a slide and keeps the package consistent", async () => {
    const out = await removeSlide(await makeDeck(), 1);
    const zip = await JSZip.loadAsync(out);
    expect(await sldIdCount(zip)).toBe(2);
    expect(zip.file("ppt/slides/slide2.xml")).toBeNull();
    expect(await orderedSlides(zip)).toEqual([
      "slides/slide1.xml",
      "slides/slide3.xml",
    ]);
    const ct = await partText(zip, "[Content_Types].xml");
    expect(ct).not.toContain('PartName="/ppt/slides/slide2.xml"');
    // No presentation rel still points at the removed part.
    const rels = await partText(zip, "ppt/_rels/presentation.xml.rels");
    expect(rels).not.toContain("slide2.xml");
  });

  it("removes the notes slide owned by a removed slide", async () => {
    const out = await removeSlide(await makeDeck(), 0);
    const zip = await JSZip.loadAsync(out);
    expect(zip.file("ppt/notesSlides/notesSlide1.xml")).toBeNull();
    const ct = await partText(zip, "[Content_Types].xml");
    expect(ct).not.toContain("notesSlide1.xml");
  });

  it("throws RangeError for an out-of-range index", async () => {
    await expect(removeSlide(await makeDeck(), 10)).rejects.toThrow(RangeError);
  });
});

describe("duplicateSlide", () => {
  it("inserts a deep copy right after the source", async () => {
    const out = await duplicateSlide(await makeDeck(), 0);
    const zip = await JSZip.loadAsync(out);
    expect(await sldIdCount(zip)).toBe(4);
    const slides = await orderedSlides(zip);
    expect(slides[0]).toBe("slides/slide1.xml");
    expect(slides[1]).toBe("slides/slide4.xml"); // copy inserted after source
    const copy = await partText(zip, "ppt/slides/slide4.xml");
    expect(copy).toContain("Hello world");
    expect(zip.file("ppt/slides/_rels/slide4.xml.rels")).not.toBeNull();
    const ct = await partText(zip, "[Content_Types].xml");
    expect(ct).toContain('PartName="/ppt/slides/slide4.xml"');
  });

  it("duplicates the notes slide instead of sharing it", async () => {
    const out = await duplicateSlide(await makeDeck(), 0);
    const zip = await JSZip.loadAsync(out);
    // PptxGenJS emits one notesSlide per slide; duplicating slide 1 adds one.
    const notesPaths = Object.keys(zip.files).filter((p) =>
      /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(p),
    );
    expect(notesPaths.length).toBe(4);
    const rels = await partText(zip, "ppt/slides/_rels/slide4.xml.rels");
    const notesTarget = rels.match(/notesSlide[^"]*\.xml/)![0];
    const notesNum = notesTarget.match(/\d+/)![0];
    const notesRels = await partText(
      zip,
      `ppt/notesSlides/_rels/notesSlide${notesNum}.xml.rels`,
    );
    expect(notesRels).toContain("slide4.xml"); // back-reference to the copy
  });

  it("throws RangeError for an out-of-range index", async () => {
    await expect(duplicateSlide(await makeDeck(), -1)).rejects.toThrow(RangeError);
  });
});

describe("moveSlide", () => {
  it("reorders sldIdLst", async () => {
    const out = await moveSlide(await makeDeck(), 0, 2);
    const zip = await JSZip.loadAsync(out);
    expect(await orderedSlides(zip)).toEqual([
      "slides/slide2.xml",
      "slides/slide3.xml",
      "slides/slide1.xml",
    ]);
  });

  it("throws RangeError for out-of-range positions", async () => {
    await expect(moveSlide(await makeDeck(), 0, 9)).rejects.toThrow(RangeError);
  });
});

describe("addBlankSlide", () => {
  it("appends a minimal valid slide referencing the first layout", async () => {
    const out = await addBlankSlide(await makeDeck());
    const zip = await JSZip.loadAsync(out);
    expect(await sldIdCount(zip)).toBe(4);
    const slides = await slidePartPaths(zip);
    const newPath = slides[slides.length - 1];
    const xml = await partText(zip, newPath);
    expect(xml).toContain("<p:sld");
    const rels = await partText(
      zip,
      `ppt/slides/_rels/${newPath.split("/").pop()}.rels`,
    );
    const layoutTarget = rels.match(/slideLayout[^"]*\.xml/)![0];
    expect(
      zip.file(`ppt/slideLayouts/${layoutTarget.split("/").pop()}`),
    ).not.toBeNull();
    const ct = await partText(zip, "[Content_Types].xml");
    expect(ct).toContain(`PartName="/${newPath}"`);
    expect(await orderedSlides(zip)).toHaveLength(4);
  });
});

describe("swapImage", () => {
  async function firstMediaPath(zip: JSZip): Promise<string> {
    const paths = Object.keys(zip.files).filter(
      (p) => p.startsWith("ppt/media/") && !p.endsWith("/"),
    );
    if (paths.length === 0) throw new Error("deck has no media parts");
    return paths[0];
  }

  it("replaces image bytes in place for the same extension", async () => {
    const deck = await makeDeck();
    const zip0 = await JSZip.loadAsync(deck);
    const path = await firstMediaPath(zip0);
    expect(path.endsWith(".png")).toBe(true);

    const other = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const out = await swapImage(deck, path, { data: other, type: "png" });
    const zip = await JSZip.loadAsync(out);
    const bytes = Buffer.from(await zip.file(path)!.async("uint8array"));
    expect(bytes.equals(other)).toBe(true);
  });

  it("renames the part and re-points rels when the extension changes", async () => {
    const deck = await makeDeck();
    const zip0 = await JSZip.loadAsync(deck);
    const path = await firstMediaPath(zip0);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const out = await swapImage(deck, path, { data: jpegBytes, type: "jpeg" });
    const zip = await JSZip.loadAsync(out);
    const newPath = path.replace(/\.[^.]+$/, ".jpeg");
    expect(zip.file(path)).toBeNull();
    expect(zip.file(newPath)).not.toBeNull();
    const slideRels = await partText(zip, "ppt/slides/_rels/slide1.xml.rels");
    expect(slideRels).toContain(newPath.split("/").pop());
    expect(slideRels).not.toContain(path.split("/").pop()!);
    const ct = await partText(zip, "[Content_Types].xml");
    expect(ct).toMatch(/<Default[^>]*Extension="jpeg"/);
  });

  it("throws for a missing part", async () => {
    await expect(
      swapImage(await makeDeck(), "ppt/media/nope.png", {
        data: PNG_1PX,
        type: "png",
      }),
    ).rejects.toThrow(/no such part/);
  });

  it("throws for an unknown image type", async () => {
    const deck = await makeDeck();
    const zip = await JSZip.loadAsync(deck);
    const path = await firstMediaPath(zip);
    await expect(
      swapImage(deck, path, { data: PNG_1PX, type: "xyz" }),
    ).rejects.toThrow(/unsupported image extension/);
  });
});

describe("corrupt input", () => {
  it("rejects non-pptx bytes for every operation", async () => {
    const junk = new Uint8Array([1, 2, 3, 4, 5]);
    await expect(replaceText(junk, "a", "b")).rejects.toThrow();
    await expect(removeSlide(junk, 0)).rejects.toThrow();
    await expect(duplicateSlide(junk, 0)).rejects.toThrow();
    await expect(moveSlide(junk, 0, 0)).rejects.toThrow();
    await expect(addBlankSlide(junk)).rejects.toThrow();
    await expect(
      swapImage(junk, "ppt/media/x.png", { data: junk, type: "png" }),
    ).rejects.toThrow();
  });
});
