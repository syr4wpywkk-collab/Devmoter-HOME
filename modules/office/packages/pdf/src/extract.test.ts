import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { extractText } from "./extract.js";

async function makePdf(
  pages: { lines?: string[]; title?: string }[],
  info?: { title?: string; author?: string }
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const spec of pages) {
    const page = doc.addPage([612, 792]);
    spec.lines?.forEach((line, i) => {
      page.drawText(line, { x: 72, y: 720 - i * 20, size: 12, font, color: rgb(0, 0, 0) });
    });
  }
  if (info?.title) doc.setTitle(info.title);
  if (info?.author) doc.setAuthor(info.author);
  return doc.save();
}

describe("extractText", () => {
  it("extracts text from a single page", async () => {
    const pdf = await makePdf([{ lines: ["Hello world"] }]);
    const r = await extractText(pdf);
    expect(r.pageCount).toBe(1);
    expect(r.pages[0].text).toContain("Hello world");
  });

  it("returns correct page count for multi-page documents", async () => {
    const pdf = await makePdf([
      { lines: ["Page one text"] },
      { lines: ["Page two text"] },
      { lines: ["Page three text"] },
    ]);
    const r = await extractText(pdf);
    expect(r.pageCount).toBe(3);
    expect(r.pages).toHaveLength(3);
    expect(r.pages[0].text).toContain("Page one text");
    expect(r.pages[1].text).toContain("Page two text");
    expect(r.pages[2].text).toContain("Page three text");
  });

  it("handles an empty page", async () => {
    const pdf = await makePdf([{ lines: ["Content"] }, {}]);
    const r = await extractText(pdf);
    expect(r.pageCount).toBe(2);
    expect(r.pages[1].text).toBe("");
    expect(r.pages[1].items).toHaveLength(0);
  });

  it("exposes item coordinates from the transform matrix", async () => {
    const pdf = await makePdf([{ lines: ["Positioned"] }]);
    const r = await extractText(pdf);
    const item = r.pages[0].items[0];
    expect(item.str).toBe("Positioned");
    expect(item.x).toBeCloseTo(72, 0);
    expect(item.y).toBeCloseTo(720, 0);
    expect(item.width).toBeGreaterThan(0);
    expect(item.height).toBeGreaterThan(0);
    expect(item.fontName).toBeTruthy();
  });

  it("joins same-line items with spaces and separate lines with newlines", async () => {
    const pdf = await makePdf([{ lines: ["First line", "Second line"] }]);
    const r = await extractText(pdf);
    expect(r.pages[0].text).toBe("First line\nSecond line");
  });

  it("returns 1-based page numbers", async () => {
    const pdf = await makePdf([{ lines: ["A"] }, { lines: ["B"] }]);
    const r = await extractText(pdf);
    expect(r.pages.map((p) => p.page)).toEqual([1, 2]);
  });

  it("extracts document metadata title and author", async () => {
    const pdf = await makePdf([{ lines: ["Meta"] }], { title: "My Doc", author: "Jane" });
    const r = await extractText(pdf);
    expect(r.metadata?.title).toBe("My Doc");
    expect(r.metadata?.author).toBe("Jane");
  });

  it("omits metadata when absent", async () => {
    const pdf = await makePdf([{ lines: ["No meta"] }]);
    const r = await extractText(pdf);
    expect(r.metadata === undefined || (!r.metadata.title && !r.metadata.author)).toBe(true);
  });
});
