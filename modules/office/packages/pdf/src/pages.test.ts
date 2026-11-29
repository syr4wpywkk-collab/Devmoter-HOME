import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import {
  deletePages,
  extractPages,
  getPageInfo,
  mergePdfs,
  reorderPages,
  rotatePages,
  splitPdf,
} from "./pages.js";

/**
 * Build a PDF whose pages all have a distinct size so we can identify
 * original pages by their dimensions in assertions.
 * Page i (0-based) is (100 + i*10) x (200 + i*10) pt.
 */
async function makePdf(pageCount: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    doc.addPage([100 + i * 10, 200 + i * 10]);
  }
  return doc.save();
}

/** Width of page `n` (1-based) in a doc made by makePdf. */
const widthOf = (n: number) => 100 + (n - 1) * 10;
const heightOf = (n: number) => 200 + (n - 1) * 10;

describe("getPageInfo", () => {
  it("returns page count and per-page size/rotation", async () => {
    const info = await getPageInfo(await makePdf(3));
    expect(info.pageCount).toBe(3);
    expect(info.pages).toHaveLength(3);
    expect(info.pages[0]).toEqual({ width: 100, height: 200, rotation: 0 });
    expect(info.pages[2]).toEqual({ width: 120, height: 220, rotation: 0 });
  });

  it("rejects empty input", async () => {
    await expect(getPageInfo(new Uint8Array(0))).rejects.toThrow(/empty/);
  });
});

describe("mergePdfs", () => {
  it("merges documents preserving order", async () => {
    const merged = await mergePdfs([await makePdf(2), await makePdf(3)]);
    const info = await getPageInfo(merged);
    expect(info.pageCount).toBe(5);
    expect(info.pages.map((p) => p.width)).toEqual([100, 110, 100, 110, 120]);
  });

  it("accepts a single input", async () => {
    const merged = await mergePdfs([await makePdf(2)]);
    expect((await getPageInfo(merged)).pageCount).toBe(2);
  });

  it("rejects an empty input list and empty files", async () => {
    await expect(mergePdfs([])).rejects.toThrow(/at least one/);
    await expect(mergePdfs([await makePdf(1), new Uint8Array(0)])).rejects.toThrow(
      /index 1.*empty|empty.*index 1/,
    );
  });
});

describe("splitPdf", () => {
  it("splits into the requested inclusive ranges", async () => {
    const data = await makePdf(5);
    const [a, b] = await splitPdf(data, [
      { from: 1, to: 2 },
      { from: 3, to: 5 },
    ]);
    expect((await getPageInfo(a)).pages.map((p) => p.width)).toEqual([100, 110]);
    expect((await getPageInfo(b)).pages.map((p) => p.width)).toEqual([
      120, 130, 140,
    ]);
  });

  it("supports single-page and overlapping ranges", async () => {
    const data = await makePdf(4);
    const [a, b] = await splitPdf(data, [
      { from: 2, to: 2 },
      { from: 1, to: 3 },
    ]);
    expect((await getPageInfo(a)).pages.map((p) => p.width)).toEqual([110]);
    expect((await getPageInfo(b)).pages.map((p) => p.width)).toEqual([
      100, 110, 120,
    ]);
  });

  it("rejects out-of-range and inverted ranges", async () => {
    const data = await makePdf(3);
    await expect(splitPdf(data, [{ from: 0, to: 2 }])).rejects.toThrow(
      /Invalid range/,
    );
    await expect(splitPdf(data, [{ from: 2, to: 9 }])).rejects.toThrow(
      /Invalid range/,
    );
    await expect(splitPdf(data, [{ from: 3, to: 2 }])).rejects.toThrow(
      /Invalid range/,
    );
  });
});

describe("extractPages", () => {
  it("extracts the requested pages in the requested order", async () => {
    const out = await extractPages(await makePdf(5), [4, 2]);
    const info = await getPageInfo(out);
    expect(info.pages.map((p) => p.width)).toEqual([widthOf(4), widthOf(2)]);
    expect(info.pages.map((p) => p.height)).toEqual([heightOf(4), heightOf(2)]);
  });

  it("rejects out-of-range, duplicate and empty page lists", async () => {
    const data = await makePdf(3);
    await expect(extractPages(data, [4])).rejects.toThrow(/out of range/);
    await expect(extractPages(data, [0])).rejects.toThrow(/out of range/);
    await expect(extractPages(data, [2, 2])).rejects.toThrow(/Duplicate/);
    await expect(extractPages(data, [])).rejects.toThrow(/non-empty/);
  });
});

describe("rotatePages", () => {
  it("rotates all pages when pages is \"all\"", async () => {
    const out = await rotatePages(await makePdf(2), "all", 90);
    const info = await getPageInfo(out);
    expect(info.pages.map((p) => p.rotation)).toEqual([90, 90]);
    // getSize stays the media box; rotation is reported separately.
    expect(info.pages[0].width).toBe(100);
  });

  it("rotates only the listed pages", async () => {
    const out = await rotatePages(await makePdf(3), [2], 180);
    const info = await getPageInfo(out);
    expect(info.pages.map((p) => p.rotation)).toEqual([0, 180, 0]);
  });

  it("accumulates rotation relative to the current angle", async () => {
    const data = await makePdf(1);
    const once = await rotatePages(data, "all", 90);
    const twice = await rotatePages(once, "all", 270);
    expect((await getPageInfo(twice)).pages[0].rotation).toBe(0);
  });

  it("rejects invalid angles and page numbers", async () => {
    const data = await makePdf(2);
    await expect(
      rotatePages(data, "all", 45 as 90),
    ).rejects.toThrow(/90, 180 or 270/);
    await expect(rotatePages(data, [3], 90)).rejects.toThrow(/out of range/);
    await expect(rotatePages(data, [], 90)).rejects.toThrow(/non-empty/);
  });
});

describe("reorderPages", () => {
  it("reorders pages according to the permutation", async () => {
    const out = await reorderPages(await makePdf(4), [3, 1, 4, 2]);
    const info = await getPageInfo(out);
    expect(info.pages.map((p) => p.width)).toEqual([
      widthOf(3),
      widthOf(1),
      widthOf(4),
      widthOf(2),
    ]);
  });

  it("accepts the identity permutation", async () => {
    const out = await reorderPages(await makePdf(3), [1, 2, 3]);
    expect((await getPageInfo(out)).pages.map((p) => p.width)).toEqual([
      100, 110, 120,
    ]);
  });

  it("rejects non-permutations", async () => {
    const data = await makePdf(3);
    await expect(reorderPages(data, [1, 2])).rejects.toThrow(/exactly 3/);
    await expect(reorderPages(data, [1, 2, 2])).rejects.toThrow(/permutation/);
    await expect(reorderPages(data, [1, 2, 4])).rejects.toThrow(/permutation/);
  });
});

describe("deletePages", () => {
  it("deletes the given pages keeping order of the rest", async () => {
    const out = await deletePages(await makePdf(5), [2, 4]);
    const info = await getPageInfo(out);
    expect(info.pageCount).toBe(3);
    expect(info.pages.map((p) => p.width)).toEqual([
      widthOf(1),
      widthOf(3),
      widthOf(5),
    ]);
  });

  it("rejects out-of-range, duplicate and empty page lists", async () => {
    const data = await makePdf(3);
    await expect(deletePages(data, [4])).rejects.toThrow(/out of range/);
    await expect(deletePages(data, [1, 1])).rejects.toThrow(/Duplicate/);
    await expect(deletePages(data, [])).rejects.toThrow(/non-empty/);
  });
});
