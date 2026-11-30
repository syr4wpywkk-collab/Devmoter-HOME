import { describe, expect, it } from "vitest";
import { extractText } from "./extract.js";
import { assertPdfInput, PdfInputError } from "./internal/guard.js";

describe("PDF input guard", () => {
  it("rejects empty input before parser allocation", async () => {
    await expect(extractText(new Uint8Array())).rejects.toMatchObject({ code: "empty_input" });
  });

  it("enforces configured input byte caps", () => {
    expect(() => assertPdfInput(new Uint8Array(8), { maxInputBytes: 7 })).toThrowError(PdfInputError);
    try {
      assertPdfInput(new Uint8Array(8), { maxInputBytes: 7 });
    } catch (error) {
      expect((error as PdfInputError).code).toBe("input_too_large");
    }
  });
});
