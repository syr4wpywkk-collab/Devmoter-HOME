/** Bounded XML input validation for OOXML package parts. */

export interface XmlSafetyLimits {
  /** UTF-8 encoded size accepted for one XML part. */
  maxInputBytes: number;
  /** Maximum element nesting depth, counting the root element as depth 1. */
  maxDepth: number;
}

export const DEFAULT_OOXML_XML_LIMITS: XmlSafetyLimits = Object.freeze({
  maxInputBytes: 16 * 1024 * 1024,
  maxDepth: 128,
});

export type XmlSafetyErrorCode =
  | "empty_input"
  | "input_too_large"
  | "xml_too_deep"
  | "dtd_unsupported"
  | "malformed_xml";

/** Stable local-library XML input error; parser output and document text are not exposed. */
export class XmlSafetyError extends Error {
  readonly code: XmlSafetyErrorCode;

  constructor(code: XmlSafetyErrorCode, message: string) {
    super(message);
    this.name = "XmlSafetyError";
    this.code = code;
  }
}

function normalizeLimits(limits: Partial<XmlSafetyLimits> | undefined): XmlSafetyLimits {
  return { ...DEFAULT_OOXML_XML_LIMITS, ...(limits ?? {}) };
}

/** Find a tag-closing `>` while respecting quoted attribute values. */
function findTagEnd(xml: string, start: number): number {
  let quote: string | null = null;
  for (let index = start + 1; index < xml.length; index += 1) {
    const ch = xml[index];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return index;
    }
  }
  return -1;
}

function malformed(message: string): XmlSafetyError {
  return new XmlSafetyError("malformed_xml", `xml rejected: ${message}`);
}

/**
 * Validate one XML part before handing it to fast-xml-parser.
 *
 * The scan is linear and deliberately small in scope: it is not a validating
 * XML parser. It rejects document type/entity declarations (the entity-expansion
 * and external-reference surface), enforces byte/depth bounds, and catches
 * malformed tag structure that would otherwise make parser resource use hard to
 * reason about. Namespace/schema validity remains the responsibility of the
 * caller's OOXML parser.
 */
export function assertXmlWithinLimits(
  xml: string,
  limitsInput?: Partial<XmlSafetyLimits>,
): void {
  const limits = normalizeLimits(limitsInput);
  if (typeof xml !== "string" || xml.length === 0) {
    throw new XmlSafetyError("empty_input", "xml rejected: input is empty");
  }
  const byteLength = new TextEncoder().encode(xml).byteLength;
  if (byteLength > limits.maxInputBytes) {
    throw new XmlSafetyError(
      "input_too_large",
      `xml rejected: input ${byteLength} bytes exceeds the ${limits.maxInputBytes} limit`,
    );
  }

  const elementStack: string[] = [];
  let position = 0;
  while (position < xml.length) {
    const open = xml.indexOf("<", position);
    if (open === -1) break;

    if (xml.startsWith("<!--", open)) {
      const end = xml.indexOf("-->", open + 4);
      if (end === -1) throw malformed("unterminated comment");
      position = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", open)) {
      const end = xml.indexOf("]]>", open + 9);
      if (end === -1) throw malformed("unterminated CDATA section");
      position = end + 3;
      continue;
    }
    if (xml.startsWith("<?", open)) {
      const end = xml.indexOf("?>", open + 2);
      if (end === -1) throw malformed("unterminated processing instruction");
      position = end + 2;
      continue;
    }
    if (xml.startsWith("<!", open)) {
      throw new XmlSafetyError(
        "dtd_unsupported",
        "xml rejected: DOCTYPE and markup/entity declarations are not supported",
      );
    }

    const end = findTagEnd(xml, open);
    if (end === -1) throw malformed("unterminated tag");
    const closing = xml.startsWith("</", open);
    const tagBody = xml.slice(open + (closing ? 2 : 1), end).trimStart();
    const tagName = /^[A-Za-z_][\w:.-]*/u.exec(tagBody)?.[0];
    if (tagName === undefined) throw malformed("invalid tag name");

    if (closing) {
      const expected = elementStack.pop();
      if (expected === undefined) throw malformed("closing tag without an opening tag");
      if (expected !== tagName) throw malformed("mismatched closing tag");
    } else {
      const selfClosing = /\/\s*$/u.test(xml.slice(open + 1, end));
      const nextDepth = elementStack.length + 1;
      if (nextDepth > limits.maxDepth) {
        throw new XmlSafetyError(
          "xml_too_deep",
          `xml rejected: nesting depth exceeds the ${limits.maxDepth} limit`,
        );
      }
      if (!selfClosing) {
        elementStack.push(tagName);
      }
    }
    position = end + 1;
  }

  if (elementStack.length !== 0) throw malformed("unclosed element");
}
