import { deflateSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import {
  drawImage,
  drawText,
  drawTextWithFont,
  embedFont,
  getMetadata,
  setMetadata,
  stampText,
} from "../src/draw.js";
import { createPdf } from "../src/internal/io.js";

const require = createRequire(import.meta.url);

async function blankPdf(pages = 1): Promise<Uint8Array> {
  const doc = await createPdf();
  for (let i = 0; i < pages; i++) doc.addPage([612, 792]);
  return doc.save();
}

async function contentStreamLength(data: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(data);
  let total = 0;
  for (const page of doc.getPages()) {
    const contents: any = page.node.Contents();
    if (!contents) continue;
    const refs = contents.asArray?.() ?? [contents];
    for (const ref of refs) {
      const stream: any = page.node.context.lookup(ref);
      total += stream?.getContents()?.length ?? 0;
    }
  }
  return total;
}

function makePng(width: number, height: number): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) raw.fill(0xff, y * (1 + width * 3) + 1, (y + 1) * (1 + width * 3));
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

const JPG_1PX = new Uint8Array(
  Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==",
    "base64",
  ),
);

const TTF_PATH = require.resolve(
  "pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf",
);

describe("drawText", () => {
  it("keeps page count unchanged", async () => {
    const out = await drawText(await blankPdf(3), 1, { text: "hi", x: 10, y: 10 });
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(3);
  });

  it("grows the content stream of the target page", async () => {
    const src = await blankPdf();
    const out = await drawText(src, 0, { text: "hello", x: 50, y: 50 });
    expect(await contentStreamLength(out)).toBeGreaterThan(
      await contentStreamLength(src),
    );
  });

  it("throws for out-of-range page index", async () => {
    await expect(
      drawText(await blankPdf(), 5, { text: "x", x: 0, y: 0 }),
    ).rejects.toThrow(RangeError);
  });
});

describe("drawTextWithFont", () => {
  it("embeds a TTF and draws text", async () => {
    const fontBytes = new Uint8Array(readFileSync(TTF_PATH));
    const handle = await embedFont(await blankPdf(), fontBytes);
    const out = await drawTextWithFont(handle, 0, {
      text: "Zażółć",
      x: 20,
      y: 20,
    });
    const doc = await PDFDocument.load(out.data);
    expect(doc.getPageCount()).toBe(1);
    expect(await contentStreamLength(out.data)).toBeGreaterThan(0);
  });
});

describe("drawImage", () => {
  it("embeds a PNG as an XObject and increases file size", async () => {
    const src = await blankPdf();
    const out = await drawImage(src, 0, {
      image: { data: makePng(8, 8), type: "png" },
      x: 10,
      y: 10,
      width: 50,
      height: 50,
    });
    expect(out.length).toBeGreaterThan(src.length);
    const doc = await PDFDocument.load(out);
    const xobjects: any = doc
      .getPages()[0]
      .node.Resources()
      ?.get(doc.context.obj("XObject") as never);
    expect(xobjects?.keys?.().length ?? 0).toBeGreaterThan(0);
  });

  it("embeds a JPG", async () => {
    const out = await drawImage(await blankPdf(), 0, {
      image: { data: JPG_1PX, type: "jpg" },
      x: 0,
      y: 0,
      opacity: 0.5,
    });
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(1);
  });
});

describe("stampText", () => {
  it("stamps all pages with a diagonal stamp", async () => {
    const src = await blankPdf(3);
    const before = await contentStreamLength(src);
    const out = await stampText(src, { text: "DRAFT", position: "diagonal" });
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(3);
    expect(await contentStreamLength(out)).toBeGreaterThan(before);
  });

  it("stamps only selected pages", async () => {
    const out = await stampText(await blankPdf(3), {
      text: "CONFIDENTIAL",
      pages: [0, 2],
      position: "header",
    });
    const doc = await PDFDocument.load(out);
    const lengths = doc.getPages().map((p) => {
      const contents: any = p.node.Contents();
      if (!contents) return 0;
      const refs = contents.asArray?.() ?? [contents];
      let total = 0;
      for (const ref of refs) {
        const stream: any = p.node.context.lookup(ref);
        total += stream?.getContents()?.length ?? 0;
      }
      return total;
    });
    expect(lengths[0]).toBeGreaterThan(0);
    expect(lengths[1]).toBe(0);
    expect(lengths[2]).toBeGreaterThan(0);
  });

  it("emits an ExtGState for translucent stamps", async () => {
    const out = await stampText(await blankPdf(), {
      text: "COPY",
      position: "footer",
      opacity: 0.3,
    });
    const doc = await PDFDocument.load(out);
    const resources = doc.getPages()[0].node.Resources()!;
    const ext = resources.get(doc.context.obj("ExtGState") as never);
    expect(ext).toBeDefined();
  });
});

describe("metadata", () => {
  it("round-trips all fields", async () => {
    const out = await setMetadata(await blankPdf(), {
      title: "Report",
      author: "Ada",
      subject: "Testing",
      keywords: ["pdf", "draw"],
      creator: "devmoter",
    });
    expect(await getMetadata(out)).toEqual({
      title: "Report",
      author: "Ada",
      subject: "Testing",
      keywords: ["pdf", "draw"],
      creator: "devmoter",
    });
  });

  it("returns empty metadata for a fresh document", async () => {
    const meta = await getMetadata(await blankPdf());
    expect(meta.title).toBeUndefined();
    expect(meta.author).toBeUndefined();
  });

  it("updates only provided fields", async () => {
    const withTitle = await setMetadata(await blankPdf(), { title: "Keep me" });
    const out = await setMetadata(withTitle, { author: "Bob" });
    const meta = await getMetadata(out);
    expect(meta.title).toBe("Keep me");
    expect(meta.author).toBe("Bob");
  });
});
