import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";
import { assertXmlWithinLimits, assertZipWithinLimits, ZipSafetyError, XmlSafetyError } from "@devmoter/office-ooxml";
import { assertPdfInput, PdfInputError } from "@devmoter/pdf";
import { OfficeError } from "./errors.js";

export const OFFICE_FORMATS = Object.freeze(["docx", "pptx", "pdf", "xlsx"] as const);
export type OfficeFormat = (typeof OFFICE_FORMATS)[number];

export type OfficeFormatProbe =
  | { format: OfficeFormat; container: "pdf" | "ooxml"; contentType?: string }
  | {
      format: null;
      container: "pdf" | "ooxml" | "unknown";
      reason:
        | "empty_input"
        | "unrecognized_container"
        | "input_too_large"
        | "invalid_archive"
        | "unsupported_archive"
        | "missing_content_types"
        | "invalid_xml"
        | "unsupported_ooxml"
        | "ambiguous_ooxml";
    };

const EXTENSIONS: Record<string, OfficeFormat> = Object.freeze({
  docx: "docx",
  pptx: "pptx",
  pdf: "pdf",
  xlsx: "xlsx",
});

const MAIN_PARTS: Record<string, { format: Exclude<OfficeFormat, "pdf">; contentType: string }> = Object.freeze({
  "word/document.xml": {
    format: "docx",
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
  },
  "ppt/presentation.xml": {
    format: "pptx",
    contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
  },
  "xl/workbook.xml": {
    format: "xlsx",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
  },
});

export function formatForFileName(name: string): OfficeFormat | null {
  const match = /\.([^.\\/]+)$/.exec(typeof name === "string" ? name.trim() : "");
  return match ? EXTENSIONS[match[1].toLowerCase()] ?? null : null;
}

function zipReason(error: unknown): Extract<OfficeFormatProbe, { format: null }>["reason"] {
  if (error instanceof ZipSafetyError) {
    if (error.code === "input_too_large") return "input_too_large";
    if (error.code === "encrypted_unsupported" || error.code === "zip64_unsupported" || error.code === "compression_unsupported") {
      return "unsupported_archive";
    }
  }
  return "invalid_archive";
}

function asArray<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/**
 * Probe bytes by content, not by trusting a filename. OOXML is identified by
 * the main-document override in [Content_Types].xml after bounded ZIP/XML checks.
 * Detection is not a claim that the format engine is integrated.
 */
export async function probeOfficeFormat(data: Uint8Array): Promise<OfficeFormatProbe> {
  if (!(data instanceof Uint8Array) || data.byteLength === 0) {
    return { format: null, container: "unknown", reason: "empty_input" };
  }
  if (data.length >= 4 && data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46) {
    try {
      assertPdfInput(data);
    } catch (error) {
      if (error instanceof PdfInputError && error.code === "input_too_large") {
        return { format: null, container: "pdf", reason: "input_too_large" };
      }
      return { format: null, container: "pdf", reason: "empty_input" };
    }
    return { format: "pdf", container: "pdf" };
  }
  if (data.length < 2 || data[0] !== 0x50 || data[1] !== 0x4b) {
    return { format: null, container: "unknown", reason: "unrecognized_container" };
  }

  try {
    await assertZipWithinLimits(data);
  } catch (error) {
    return { format: null, container: "ooxml", reason: zipReason(error) };
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    return { format: null, container: "ooxml", reason: "invalid_archive" };
  }
  const typesPart = zip.file("[Content_Types].xml");
  if (!typesPart) return { format: null, container: "ooxml", reason: "missing_content_types" };

  let xml: string;
  try {
    xml = await typesPart.async("string");
    assertXmlWithinLimits(xml);
  } catch (error) {
    if (error instanceof XmlSafetyError && error.code === "input_too_large") {
      return { format: null, container: "ooxml", reason: "input_too_large" };
    }
    return { format: null, container: "ooxml", reason: "invalid_xml" };
  }

  const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" }).parse(xml) as Record<string, unknown>;
  const types = parsed.Types as Record<string, unknown> | undefined;
  const overrides = asArray(types?.Override as Record<string, unknown> | Record<string, unknown>[] | undefined);
  const byPart = new Map<string, string>();
  for (const entry of overrides) {
    const part = String(entry["@_PartName"] ?? "").replace(/^\//, "");
    if (part) byPart.set(part, String(entry["@_ContentType"] ?? ""));
  }

  const rootRels = zip.file("_rels/.rels");
  if (rootRels) {
    try {
      const relXml = await rootRels.async("string");
      assertXmlWithinLimits(relXml);
      const relDoc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" }).parse(relXml) as Record<string, unknown>;
      const relationships = relDoc.Relationships as Record<string, unknown> | undefined;
      const main = asArray(relationships?.Relationship as Record<string, unknown> | Record<string, unknown>[] | undefined)
        .filter(entry => String(entry["@_Type"] ?? "").endsWith("/officeDocument"));
      if (main.length > 1) return { format: null, container: "ooxml", reason: "ambiguous_ooxml" };
      if (main.length === 1) {
        const target = String(main[0]["@_Target"] ?? "");
        if (main[0]["@_TargetMode"] === "External" || !target || /[:?#\\]/.test(target)) {
          return { format: null, container: "ooxml", reason: "unsupported_ooxml" };
        }
        const segments: string[] = [];
        for (const part of target.split("/")) {
          if (part === "..") {
            if (!segments.length) return { format: null, container: "ooxml", reason: "unsupported_ooxml" };
            segments.pop();
          } else if (part && part !== ".") segments.push(part);
        }
        const resolved = segments.join("/");
        const contentType = byPart.get(resolved);
        const spec = Object.values(MAIN_PARTS).find(item => item.contentType === contentType);
        if (!spec || !zip.file(resolved)) return { format: null, container: "ooxml", reason: "unsupported_ooxml" };
        return { format: spec.format, container: "ooxml", contentType: spec.contentType };
      }
    } catch (error) {
      return { format: null, container: "ooxml", reason: error instanceof XmlSafetyError && error.code === "input_too_large" ? "input_too_large" : "invalid_xml" };
    }
  }

  const matches: { format: OfficeFormat; contentType: string }[] = [];
  for (const [part, spec] of Object.entries(MAIN_PARTS)) {
    const actual = byPart.get(part);
    if (actual !== undefined) {
      if (actual === spec.contentType) matches.push({ format: spec.format, contentType: actual });
      else return { format: null, container: "ooxml", reason: "unsupported_ooxml" };
    }
  }
  if (matches.length === 1) return { format: matches[0].format, container: "ooxml", contentType: matches[0].contentType };
  if (matches.length > 1) return { format: null, container: "ooxml", reason: "ambiguous_ooxml" };
  return { format: null, container: "ooxml", reason: "unsupported_ooxml" };
}


/** Map a failed content probe to the facade's stable error vocabulary. */
export function officeErrorForFailedProbe(probe: Extract<OfficeFormatProbe, { format: null }>): OfficeError {
  if (probe.reason === "empty_input") return new OfficeError("empty_input", "office document input is empty");
  if (probe.reason === "input_too_large") return new OfficeError("input_too_large", "office document input exceeds the safety limit");
  if (probe.reason === "invalid_archive" || probe.reason === "unsupported_archive" || probe.reason === "invalid_xml") {
    return new OfficeError("invalid_document", "office document container or XML is invalid");
  }
  return new OfficeError("format_unknown", `office document format could not be probed (${probe.reason})`);
}

/** Enforce that a caller-supplied filename extension agrees with content sniffing. */
export function assertFormatMatchesFileName(name: string, probe: OfficeFormatProbe): OfficeFormat {
  const expected = formatForFileName(name);
  if (!expected) throw new OfficeError("format_unknown", "office document filename has an unsupported extension");
  if (!probe.format) throw officeErrorForFailedProbe(probe);
  if (probe.format !== expected) {
    throw new OfficeError("format_mismatch", `office document content is ${probe.format}, not ${expected}`);
  }
  return probe.format;
}
