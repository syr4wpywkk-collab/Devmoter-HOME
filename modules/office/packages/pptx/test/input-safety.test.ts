import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { XmlSafetyError } from "@devmoter/office-ooxml";
import { readOutline, renderDeck } from "../src/index.js";

async function withDoctypedContentTypes(): Promise<Uint8Array> {
  const bytes = await renderDeck({ slides: [{ type: "title", title: "Deck" }] });
  const zip = await JSZip.loadAsync(bytes);
  zip.file("[Content_Types].xml", `<!DOCTYPE Types [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Types/>`);
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

describe("pptx input safety", () => {
  it("rejects DTD/entity markup before fast-xml-parser sees an XML part", async () => {
    await expect(readOutline(await withDoctypedContentTypes())).rejects.toMatchObject({
      code: "dtd_unsupported",
    });
    await readOutline(await withDoctypedContentTypes()).then(
      () => Promise.reject(new Error("expected rejection")),
      (error: unknown) => expect(error).toBeInstanceOf(XmlSafetyError),
    );
  });
});
