import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import {
  assertFormatMatchesFileName,
  createOfficeArtifactMetadata,
  createOfficeDocument,
  formatForFileName,
  OFFICE_FORMAT_CAPABILITIES,
  OfficeError,
  probeOfficeFormat,
  readOfficeDocument,
} from "../src/index.js";

const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

async function docxFixture(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  );
  zip.file("_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>`);
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

async function fixtures() {
  const pdf = await createOfficeDocument({ format: "pdf", options: { pages: [[{ text: "Hello" }]] } });
  const pptx = await createOfficeDocument({ format: "pptx", spec: { slides: [{ type: "title", title: "Deck" }] } });
  const xlsx = await createOfficeDocument({
    format: "xlsx",
    workbook: { sheets: [{ name: "Sheet1", cells: new Map([["A1", { value: 2 }]]) }] },
  });
  return { pdf, pptx, xlsx, docx: await docxFixture() };
}

describe("format probing", () => {
  it("detects implemented OOXML/PDF formats by content", async () => {
    const f = await fixtures();
    for (const format of ["pdf", "pptx", "xlsx", "docx"] as const) {
      const probe = await probeOfficeFormat(f[format]);
      expect(probe.format).toBe(format);
    }
  });

  it("maps filename extensions and rejects content mismatches", async () => {
    const f = await fixtures();
    expect(formatForFileName("report.xlsx")).toBe("xlsx");
    expect(assertFormatMatchesFileName("report.xlsx", await probeOfficeFormat(f.xlsx))).toBe("xlsx");
    expect(() => assertFormatMatchesFileName("report.docx", { format: "pdf", container: "pdf" })).toThrowError(
      expect.objectContaining({ code: "format_mismatch" }) as Error,
    );
  });

  it("classifies malformed, corrupt and unsupported input without throwing parser internals", async () => {
    expect((await probeOfficeFormat(new Uint8Array())).format).toBeNull();
    expect((await probeOfficeFormat(new TextEncoder().encode("plain text"))).format).toBeNull();
    expect((await probeOfficeFormat(new TextEncoder().encode("PKnot a zip"))).format).toBeNull();
    const zip = new JSZip();
    zip.file("[Content_Types].xml", `<!DOCTYPE x [<!ENTITY e "x">]><Types/>`);
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const probe = await probeOfficeFormat(bytes);
    expect(probe.format).toBeNull();
    if (!probe.format) expect(["invalid_xml", "invalid_archive"]).toContain(probe.reason);
  });
});

describe("document operations", () => {
  it("reads implemented projections", async () => {
    const f = await fixtures();
    const pdf = await readOfficeDocument(f.pdf, { includePdfText: true });
    expect(pdf.format).toBe("pdf");
    if (pdf.format === "pdf") expect(pdf.pageInfo.pageCount).toBe(1);
    const pptx = await readOfficeDocument(f.pptx);
    expect(pptx.format).toBe("pptx");
    if (pptx.format === "pptx") expect(pptx.outline.slideCount).toBe(1);
    const xlsx = await readOfficeDocument(f.xlsx);
    expect(xlsx.format).toBe("xlsx");
    if (xlsx.format === "xlsx") expect(xlsx.workbook.sheets[0].cells.get("A1")?.value).toBe(2);
  });

  it("detects docx but rejects processing as not integrated", async () => {
    const f = await fixtures();
    await expect(readOfficeDocument(f.docx)).rejects.toMatchObject({ code: "format_not_integrated" });
    await expect(createOfficeDocument({ format: "docx" })).rejects.toMatchObject({ code: "operation_not_integrated" });
    expect(OFFICE_FORMAT_CAPABILITIES.docx.read).toBe("not-integrated");
  });

  it("rejects corrupt implemented-format bytes with a stable local error", async () => {
    await expect(readOfficeDocument(new TextEncoder().encode("%PDF broken"))).rejects.toBeInstanceOf(OfficeError);
  });
});

describe("artifact metadata", () => {
  it("hashes bytes and records truthful local operation capabilities without BASE I/O", async () => {
    const f = await fixtures();
    const probe = await probeOfficeFormat(f.xlsx);
    if (!probe.format) throw new Error("probe failed");
    const artifact = createOfficeArtifactMetadata({ name: "report.xlsx", data: f.xlsx, probe });
    expect(artifact.module).toBe("office");
    expect(artifact.kind).toBe("document");
    expect(artifact.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(artifact.sizeBytes).toBe(f.xlsx.byteLength);
    expect(artifact.metadata.format).toBe("xlsx");
    expect(artifact.metadata.integration).toBe("local-metadata-only");
    expect(artifact.metadata.operations.calculate).toBe("partial");
  });

  it("rejects unsafe artifact names", async () => {
    const f = await fixtures();
    const probe = await probeOfficeFormat(f.pdf);
    if (!probe.format) throw new Error("probe failed");
    expect(() => createOfficeArtifactMetadata({ name: "../secret.pdf", data: f.pdf, probe })).toThrowError(
      expect.objectContaining({ code: "invalid_document" }) as Error,
    );
  });
});

it("recognizes the XLSX main part at a nonstandard package path", async () => {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<Types><Override PartName="/custom/book.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>');
  zip.file("_rels/.rels", '<Relationships><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="custom/book.xml"/></Relationships>');
  zip.file("custom/book.xml", "<workbook/>");
  expect((await probeOfficeFormat(await zip.generateAsync({ type: "uint8array" }))).format).toBe("xlsx");
});
it("rejects an overflowing PDF instead of discarding text", async () => {
  await expect(createOfficeDocument({ format: "pdf", options: { pages: [Array.from({ length: 43 }, () => ({ text: "line" }))] } })).rejects.toThrow();
});
