import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { XmlSafetyError } from "@devmoter/office-ooxml";
import { readWorkbook, writeWorkbook } from "../src/index.js";

async function withDoctypedWorkbook(): Promise<Uint8Array> {
  const bytes = await writeWorkbook({ sheets: [{ name: "Sheet1", cells: new Map() }] });
  const zip = await JSZip.loadAsync(bytes);
  zip.file("xl/workbook.xml", `<!DOCTYPE workbook [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook/>`);
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

describe("xlsx input safety", () => {
  it("rejects DTD/entity markup before fast-xml-parser sees an XML part", async () => {
    await expect(readWorkbook(await withDoctypedWorkbook())).rejects.toMatchObject({
      code: "dtd_unsupported",
    });
    await readWorkbook(await withDoctypedWorkbook()).then(
      () => Promise.reject(new Error("expected rejection")),
      (error: unknown) => expect(error).toBeInstanceOf(XmlSafetyError),
    );
  });
});
