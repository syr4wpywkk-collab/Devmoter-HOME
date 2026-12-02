import { describe, expect, it } from "vitest";
import {
  assertXmlWithinLimits,
  DEFAULT_OOXML_XML_LIMITS,
  XmlSafetyError,
} from "../src/index.js";

function codeOf(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(XmlSafetyError);
    return (error as XmlSafetyError).code;
  }
}

describe("assertXmlWithinLimits", () => {
  it("accepts ordinary OOXML markup with comments, CDATA and processing instructions", () => {
    expect(() =>
      assertXmlWithinLimits(
        `<?xml version="1.0"?><root><!-- <ignored> --><a x="1 > 0"><![CDATA[<text>]]><b/></a></root>`,
      ),
    ).not.toThrow();
  });

  it("rejects an empty input", () => {
    expect(codeOf(() => assertXmlWithinLimits(""))).toBe("empty_input");
  });

  it("rejects XML over the configured byte cap", () => {
    expect(codeOf(() => assertXmlWithinLimits("<root>abcdef</root>", { maxInputBytes: 8 }))).toBe(
      "input_too_large",
    );
  });

  it("rejects DOCTYPE and entity declarations before parsing", () => {
    const xml = `<!DOCTYPE root [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root>&xxe;</root>`;
    expect(codeOf(() => assertXmlWithinLimits(xml))).toBe("dtd_unsupported");
  });

  it("rejects excessive nesting depth", () => {
    const xml = `${"<a>".repeat(5)}x${"</a>".repeat(5)}`;
    expect(codeOf(() => assertXmlWithinLimits(xml, { maxDepth: 4 }))).toBe("xml_too_deep");
    expect(codeOf(() => assertXmlWithinLimits("<a><b><c/></b></a>", { maxDepth: 2 }))).toBe(
      "xml_too_deep",
    );
  });

  it("rejects malformed and unclosed tag structure", () => {
    for (const xml of ["<root>", "</root>", "<root><a></root>", "<root><a></b></root>", "<root"]) {
      expect(codeOf(() => assertXmlWithinLimits(xml)), xml).toBe("malformed_xml");
    }
  });

  it("uses strict defaults aligned with the package part cap", () => {
    expect(DEFAULT_OOXML_XML_LIMITS).toEqual({
      maxInputBytes: 16 * 1024 * 1024,
      maxDepth: 128,
    });
  });
});
