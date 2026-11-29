import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { readWorkbook } from "../src/read.js";
import { writeWorkbook } from "../src/write.js";
import type { Workbook, WorkbookCell } from "../src/model.js";

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/**
 * Build a small .xlsx by hand (shared strings, two sheets, styles with a date
 * numFmt, merged cells, formulas, booleans and an error cell) so the read side
 * is tested against real OOXML, not our own writer output.
 */
async function fixture(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
      `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
      `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
      `<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
      `</Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  );
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0"?><workbook xmlns="${MAIN}" xmlns:r="${R}"><sheets>` +
      `<sheet name="Summary" sheetId="1" r:id="rId1"/>` +
      `<sheet name="Data &amp; More" sheetId="2" r:id="rId2"/>` +
      `</sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/>` +
      `<Relationship Id="rId2" Type="${R}/worksheet" Target="worksheets/sheet2.xml"/>` +
      `<Relationship Id="rId3" Type="${R}/styles" Target="styles.xml"/>` +
      `<Relationship Id="rId4" Type="${R}/sharedStrings" Target="sharedStrings.xml"/>` +
      `<Relationship Id="rId5" Type="${R}/theme" Target="theme/theme1.xml"/>` +
      `</Relationships>`,
  );
  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0"?><sst xmlns="${MAIN}" count="4" uniqueCount="3">` +
      `<si><t>Revenue</t></si>` +
      `<si><t xml:space="preserve"> padded </t></si>` +
      `<si><r><t>Rich</t></r><r><t> text</t></r></si>` +
      `</sst>`,
  );
  zip.file(
    "xl/styles.xml",
    `<?xml version="1.0"?><styleSheet xmlns="${MAIN}">` +
      `<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>` +
      `<fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders>` +
      `<cellStyleXfs count="1"><xf/></cellStyleXfs>` +
      `<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs>` +
      `</styleSheet>`,
  );
  zip.file("xl/theme/theme1.xml", `<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/>`);
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0"?><worksheet xmlns="${MAIN}" xmlns:r="${R}">` +
      `<dimension ref="A1:C4"/><sheetViews><sheetView workbookViewId="0"/></sheetViews>` +
      `<cols><col min="1" max="3" width="12"/></cols>` +
      `<sheetData>` +
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>4200.5</v></c><c r="C1" s="1"><v>45292</v></c></row>` +
      `<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="b"><v>1</v></c></row>` +
      `<row r="3"><c r="A3" t="inlineStr"><is><t>inline</t></is></c><c r="B3"><f>SUM(B1:B1)*2</f><v>8401</v></c></row>` +
      `<row r="4"><c r="A4" t="e"><v>#DIV/0!</v></c><c r="B4" t="str"><f>TEXT(B1,"0")</f><v>4200</v></c></row>` +
      `</sheetData>` +
      `<mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells>` +
      `<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>` +
      `</worksheet>`,
  );
  zip.file(
    "xl/worksheets/sheet2.xml",
    `<?xml version="1.0"?><worksheet xmlns="${MAIN}">` +
      `<dimension ref="A1:B2"/><sheetData>` +
      `<row r="1"><c r="A1" t="s"><v>2</v></c><c r="B1"><v>-7</v></c></row>` +
      `<row r="2"><c r="A2" t="b"><v>0</v></c></row>` +
      `</sheetData></worksheet>`,
  );
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

const asEntries = (wb: Workbook) =>
  wb.sheets.map((s) => ({
    name: s.name,
    merges: s.merges ?? [],
    cells: [...s.cells.entries()].sort(([a], [b]) => a.localeCompare(b)),
  }));

describe("readWorkbook", () => {
  it("reads sheet names in order", async () => {
    const wb = await readWorkbook(await fixture());
    expect(wb.sheets.map((s) => s.name)).toEqual(["Summary", "Data & More"]);
  });

  it("reads numbers, booleans, shared, inline, rich and error cells", async () => {
    const wb = await readWorkbook(await fixture());
    const s1 = wb.sheets[0].cells;
    const s2 = wb.sheets[1].cells;
    expect(s1.get("A1")?.value).toBe("Revenue");
    expect(s1.get("A2")?.value).toBe(" padded ");
    expect(s2.get("A1")?.value).toBe("Rich text");
    expect(s1.get("A3")?.value).toBe("inline");
    expect(s1.get("B1")?.value).toBe(4200.5);
    expect(s2.get("B1")?.value).toBe(-7);
    expect(s1.get("B2")?.value).toBe(true);
    expect(s2.get("A2")?.value).toBe(false);
    expect(s1.get("A4")).toMatchObject({ value: "#DIV/0!", error: true });
  });

  it("keeps formulas verbatim alongside cached values", async () => {
    const wb = await readWorkbook(await fixture());
    expect(wb.sheets[0].cells.get("B3")).toMatchObject({
      formula: "SUM(B1:B1)*2",
      value: 8401,
    });
    expect(wb.sheets[0].cells.get("B4")).toMatchObject({
      formula: 'TEXT(B1,"0")',
      value: "4200",
    });
  });

  it("keeps date serials raw and the number-format aside", async () => {
    const wb = await readWorkbook(await fixture());
    expect(wb.sheets[0].cells.get("C1")).toMatchObject({
      value: 45292,
      style: 1,
      numberFormat: "yyyy-mm-dd",
    });
  });

  it("records merges and dimension", async () => {
    const wb = await readWorkbook(await fixture());
    expect(wb.sheets[0].merges).toEqual(["A1:C1"]);
    expect(wb.sheets[0].dimension).toBe("A1:C4");
    expect(wb.sheets[1].merges).toBeUndefined();
  });
});

describe("writeWorkbook (fresh)", () => {
  it("emits a minimal workbook that reads back identically", async () => {
    const model: Workbook = {
      sheets: [
        {
          name: "One",
          cells: new Map<string, WorkbookCell>([
            ["A1", { value: "hello" }],
            ["B2", { value: 42 }],
            ["C3", { formula: "B2*2", value: 84 }],
            ["A3", { value: true }],
          ]),
          merges: ["A1:B1"],
        },
        { name: "Two", cells: new Map([["A1", { value: "x & y" }]]) },
      ],
    };
    const back = await readWorkbook(await writeWorkbook(model));
    expect(asEntries(back)).toEqual(asEntries(model));
  });

  it("handles an empty workbook", async () => {
    const back = await readWorkbook(await writeWorkbook({ sheets: [] }));
    expect(back.sheets).toEqual([]);
  });
});

describe("writeWorkbook (patch)", () => {
  it("keeps untouched parts byte-identical and preserves formulas/styles", async () => {
    const original = await fixture();
    const model = await readWorkbook(original);
    model.sheets[0].cells.set("B1", { value: 999 });
    model.sheets[0].cells.set("D2", { value: "new string" });
    const out = await writeWorkbook(model, original);

    const before = await JSZip.loadAsync(original);
    const after = await JSZip.loadAsync(out);
    for (const path of [
      "xl/styles.xml",
      "xl/theme/theme1.xml",
      "xl/workbook.xml",
      "xl/worksheets/sheet2.xml",
    ])
      expect(await after.file(path)!.async("string")).toBe(
        await before.file(path)!.async("string"),
      );

    const back = await readWorkbook(out);
    expect(back.sheets[0].cells.get("B1")?.value).toBe(999);
    expect(back.sheets[0].cells.get("D2")?.value).toBe("new string");
    expect(back.sheets[0].cells.get("B3")?.formula).toBe("SUM(B1:B1)*2");
    expect(back.sheets[0].cells.get("C1")?.style).toBe(1);
    expect(back.sheets[0].merges).toEqual(["A1:C1"]);
  });

  it("is a no-op byte-stable write when nothing changed", async () => {
    const original = await fixture();
    const model = await readWorkbook(original);
    const out = await writeWorkbook(model, original);
    const before = await JSZip.loadAsync(original);
    const after = await JSZip.loadAsync(out);
    for (const path of Object.keys(before.files).filter((p) => !before.files[p].dir))
      expect(await after.file(path)!.async("string"), path).toBe(
        await before.file(path)!.async("string"),
      );
  });

  it("adds a sheet without disturbing existing parts", async () => {
    const original = await fixture();
    const model = await readWorkbook(original);
    model.sheets.push({
      name: "Added",
      cells: new Map([
        ["A1", { value: "fresh" }],
        ["B1", { formula: "1+2", value: 3 }],
      ]),
    });
    const out = await writeWorkbook(model, original);
    const back = await readWorkbook(out);
    expect(back.sheets.map((s) => s.name)).toEqual(["Summary", "Data & More", "Added"]);
    expect(back.sheets[2].cells.get("A1")?.value).toBe("fresh");
    expect(back.sheets[2].cells.get("B1")).toMatchObject({ formula: "1+2", value: 3 });
    const after = await JSZip.loadAsync(out);
    const before = await JSZip.loadAsync(original);
    expect(await after.file("xl/worksheets/sheet1.xml")!.async("string")).toBe(
      await before.file("xl/worksheets/sheet1.xml")!.async("string"),
    );
  });

  it("updates merges and removes cells", async () => {
    const original = await fixture();
    const model = await readWorkbook(original);
    model.sheets[0].merges = ["A2:B2"];
    model.sheets[0].cells.delete("A4");
    const out = await writeWorkbook(model, original);
    const back = await readWorkbook(out);
    expect(back.sheets[0].merges).toEqual(["A2:B2"]);
    expect(back.sheets[0].cells.has("A4")).toBe(false);
    const xml = await (await JSZip.loadAsync(out))
      .file("xl/worksheets/sheet1.xml")!
      .async("string");
    expect(xml).toContain('<mergeCell ref="A2:B2"/>');
    // Parts outside the patched regions keep their bytes.
    expect(xml).toContain("<pageMargins");
    expect(xml).toContain("<cols>");
  });

  it("rejects removing a sheet in patch mode", async () => {
    const original = await fixture();
    const model = await readWorkbook(original);
    model.sheets.pop();
    await expect(writeWorkbook(model, original)).rejects.toThrow(
      /removing sheets is not supported/,
    );
  });
});
