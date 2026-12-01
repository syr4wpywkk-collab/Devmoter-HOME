import {
  degrees,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFOptionList,
  PDFRadioGroup,
  PDFTextField,
  rgb,
  StandardFonts,
} from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { loadPdf, savePdf } from "./internal/io.js";
import { standardFontDataUrl } from "./extract.js";
import { assertPdfInput } from "./internal/guard.js";

/**
 * Self-contained CLI driver for the pdf package.
 *
 * Command logic is factored into `runCli(argv, io)` so tests can invoke it
 * directly against temp files without spawning a process. `src/bin.ts` wires
 * it to the real filesystem and process streams.
 */

export interface CliIo {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  /** Append a line to standard output (JSON summaries). */
  stdout(line: string): void;
  /** Append a line to standard error (JSON errors). */
  stderr(line: string): void;
}

export const USAGE = `pdf-cli — drive every pdf capability from the command line

Usage: pdf <command> [args] [options]

Commands:
  info <in.pdf>                            JSON summary: pages, metadata, form fields
  merge <out.pdf> <in1.pdf> <in2.pdf>...   Concatenate PDFs into out.pdf
  split <in.pdf> <out-prefix>              One PDF per page: <out-prefix>-1.pdf ...
  extract-pages <in.pdf> <out.pdf> --pages <spec>
                                           Keep only pages in spec (1-based: "1-3,5")
  rotate <in.pdf> <out.pdf> --degrees <deg> [--pages <spec>]
                                           Rotate pages by 90/180/270 degrees
  fill-form <in.pdf> <out.pdf> --fields <json|file.json>
                                           Fill AcroForm fields from a JSON object
  stamp <in.pdf> <out.pdf> --text <text> [--pages <spec>]
                                           Stamp diagonal text on each page
  extract-text <in.pdf> <out.txt>          Extract text (pdf.js), one block per page

All commands print a JSON summary to stdout. Errors print a JSON object to
stderr and exit non-zero.`;

const HELP_FLAGS = new Set(["-h", "--help", "help"]);

interface ParsedArgs {
  positional: string[];
  options: Map<string, string>;
}

function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        options.set(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const value = args[i + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new CliError(`Option ${a} requires a value`);
        }
        options.set(a.slice(2), value);
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, options };
}

class CliError extends Error {}

/** Expand a 1-based page spec like "1-3,5,8-" into 0-based indices. */
export function parsePageSpec(spec: string, pageCount: number): number[] {
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const m = /^(\d+)?-(\d+)?$|^(\d+)$/.exec(part.trim());
    if (!m) throw new CliError(`Invalid page spec part: "${part}"`);
    let lo: number;
    let hi: number;
    if (m[3] !== undefined) {
      lo = hi = parseInt(m[3], 10);
    } else {
      lo = m[1] === undefined ? 1 : parseInt(m[1], 10);
      hi = m[2] === undefined ? pageCount : parseInt(m[2], 10);
    }
    if (lo < 1 || hi > pageCount || lo > hi) {
      throw new CliError(
        `Page range ${part} out of bounds (document has ${pageCount} pages)`,
      );
    }
    for (let p = lo; p <= hi; p++) out.add(p - 1);
  }
  return [...out].sort((a, b) => a - b);
}

async function cmdInfo(io: CliIo, path: string): Promise<Record<string, unknown>> {
  const doc = await loadPdf(await io.readFile(path));
  const form = doc.getForm();
  const fields = form.getFields().map((f) => ({
    name: f.getName(),
    type: f.constructor.name,
  }));
  return {
    command: "info",
    file: path,
    pages: doc.getPageCount(),
    title: doc.getTitle() ?? null,
    author: doc.getAuthor() ?? null,
    subject: doc.getSubject() ?? null,
    creator: doc.getCreator() ?? null,
    producer: doc.getProducer() ?? null,
    creationDate: doc.getCreationDate()?.toISOString() ?? null,
    modificationDate: doc.getModificationDate()?.toISOString() ?? null,
    formFieldCount: fields.length,
    formFields: fields,
  };
}

async function cmdMerge(
  io: CliIo,
  outPath: string,
  inputs: string[],
): Promise<Record<string, unknown>> {
  const out = await PDFDocument.create();
  let pages = 0;
  for (const input of inputs) {
    const src = await loadPdf(await io.readFile(input));
    const copied = await out.copyPages(src, src.getPageIndices());
    copied.forEach((p) => out.addPage(p));
    pages += copied.length;
  }
  await io.writeFile(outPath, await savePdf(out));
  return { command: "merge", output: outPath, inputs, pages };
}

async function cmdSplit(
  io: CliIo,
  inPath: string,
  outPrefix: string,
): Promise<Record<string, unknown>> {
  const src = await loadPdf(await io.readFile(inPath));
  const outputs: string[] = [];
  for (let i = 0; i < src.getPageCount(); i++) {
    const doc = await PDFDocument.create();
    const [page] = await doc.copyPages(src, [i]);
    doc.addPage(page);
    const name = `${outPrefix}-${i + 1}.pdf`;
    await io.writeFile(name, await savePdf(doc));
    outputs.push(name);
  }
  return { command: "split", input: inPath, pages: src.getPageCount(), outputs };
}

async function cmdExtractPages(
  io: CliIo,
  inPath: string,
  outPath: string,
  spec: string,
): Promise<Record<string, unknown>> {
  const src = await loadPdf(await io.readFile(inPath));
  const indices = parsePageSpec(spec, src.getPageCount());
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, indices);
  pages.forEach((p) => out.addPage(p));
  await io.writeFile(outPath, await savePdf(out));
  return {
    command: "extract-pages",
    input: inPath,
    output: outPath,
    extractedPages: indices.map((i) => i + 1),
    pages: pages.length,
  };
}

async function cmdRotate(
  io: CliIo,
  inPath: string,
  outPath: string,
  deg: number,
  spec?: string,
): Promise<Record<string, unknown>> {
  const doc = await loadPdf(await io.readFile(inPath));
  if (deg % 90 !== 0) {
    throw new CliError(`--degrees must be a multiple of 90, got ${deg}`);
  }
  const indices = spec
    ? parsePageSpec(spec, doc.getPageCount())
    : doc.getPageIndices();
  for (const i of indices) {
    const page = doc.getPage(i);
    page.setRotation(degrees(page.getRotation().angle + deg));
  }
  await io.writeFile(outPath, await savePdf(doc));
  return {
    command: "rotate",
    input: inPath,
    output: outPath,
    degrees: deg,
    rotatedPages: indices.map((i) => i + 1),
  };
}

async function cmdFillForm(
  io: CliIo,
  inPath: string,
  outPath: string,
  fieldsArg: string,
): Promise<Record<string, unknown>> {
  // --fields accepts either an inline JSON object or a path to a .json file.
  let values: Record<string, unknown>;
  if (fieldsArg.trimStart().startsWith("{")) {
    values = JSON.parse(fieldsArg);
  } else {
    values = JSON.parse(new TextDecoder().decode(await io.readFile(fieldsArg)));
  }
  const doc = await loadPdf(await io.readFile(inPath));
  const form = doc.getForm();
  const filled: string[] = [];
  const missing: string[] = [];
  const failed: { name: string; error: string }[] = [];

  const fields = new Map(form.getFields().map((f) => [f.getName(), f]));

  for (const [name, value] of Object.entries(values)) {
    try {
      const field = fields.get(name);
      if (field instanceof PDFTextField) {
        field.setText(String(value));
      } else if (field instanceof PDFCheckBox) {
        value === true || value === "true" || value === "yes" || value === "1"
          ? field.check()
          : field.uncheck();
      } else if (field instanceof PDFDropdown) {
        field.select(String(value));
      } else if (field instanceof PDFOptionList) {
        field.select(Array.isArray(value) ? value.map(String) : String(value));
      } else if (field instanceof PDFRadioGroup) {
        field.select(String(value));
      } else {
        missing.push(name);
        continue;
      }
      filled.push(name);
    } catch (e) {
      failed.push({ name, error: (e as Error).message });
    }
  }
  form.updateFieldAppearances();
  await io.writeFile(outPath, await savePdf(doc));
  return {
    command: "fill-form",
    input: inPath,
    output: outPath,
    filled,
    missing,
    failed,
  };
}

async function cmdStamp(
  io: CliIo,
  inPath: string,
  outPath: string,
  text: string,
  spec?: string,
): Promise<Record<string, unknown>> {
  const doc = await loadPdf(await io.readFile(inPath));
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const indices = spec
    ? parsePageSpec(spec, doc.getPageCount())
    : doc.getPageIndices();
  const fontSize = 48;
  const textWidth = font.widthOfTextAtSize(text, fontSize);
  for (const i of indices) {
    const page = doc.getPage(i);
    const { width, height } = page.getSize();
    page.drawText(text, {
      x: width / 2 - textWidth / 2,
      y: height / 2,
      size: fontSize,
      font,
      color: rgb(0.8, 0.1, 0.1),
      opacity: 0.4,
      rotate: degrees(45),
    });
  }
  await io.writeFile(outPath, await savePdf(doc));
  return {
    command: "stamp",
    input: inPath,
    output: outPath,
    text,
    stampedPages: indices.map((i) => i + 1),
  };
}

async function cmdExtractText(
  io: CliIo,
  inPath: string,
  outPath: string,
): Promise<Record<string, unknown>> {
  const raw = await io.readFile(inPath);
  assertPdfInput(new Uint8Array(raw));
  // pdfjs-dist rejects Node Buffers; hand it a plain Uint8Array.
  const loadingTask = getDocument({
    data: new Uint8Array(raw),
    isEvalSupported: false,
    standardFontDataUrl,
    disableFontFace: true,
  });
  const doc = await loadingTask.promise;
  const pageTexts: string[] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      pageTexts.push(text);
    }
  } finally {
    await loadingTask.destroy();
  }
  const full = pageTexts.join("\n\n");
  await io.writeFile(outPath, full + "\n");
  return {
    command: "extract-text",
    input: inPath,
    output: outPath,
    pages: doc.numPages,
    chars: full.length,
  };
}

/**
 * Run a CLI command. Returns the exit code (0 = success). Summaries are
 * written to io.stdout as JSON; errors to io.stderr as a JSON object.
 */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (!command || HELP_FLAGS.has(command)) {
      io.stdout(USAGE);
      return command === undefined ? 1 : 0;
    }
    const { positional, options } = parseArgs(rest);
    let summary: Record<string, unknown>;
    switch (command) {
      case "info": {
        if (positional.length !== 1)
          throw new CliError("info requires: <in.pdf>");
        summary = await cmdInfo(io, positional[0]);
        break;
      }
      case "merge": {
        if (positional.length < 3)
          throw new CliError(
            "merge requires: <out.pdf> <in1.pdf> <in2.pdf> [...]",
          );
        summary = await cmdMerge(io, positional[0], positional.slice(1));
        break;
      }
      case "split": {
        if (positional.length !== 2)
          throw new CliError("split requires: <in.pdf> <out-prefix>");
        summary = await cmdSplit(io, positional[0], positional[1]);
        break;
      }
      case "extract-pages": {
        const spec = options.get("pages");
        if (positional.length !== 2 || !spec)
          throw new CliError(
            "extract-pages requires: <in.pdf> <out.pdf> --pages <spec>",
          );
        summary = await cmdExtractPages(io, positional[0], positional[1], spec);
        break;
      }
      case "rotate": {
        const deg = options.get("degrees");
        if (positional.length !== 2 || deg === undefined)
          throw new CliError(
            "rotate requires: <in.pdf> <out.pdf> --degrees <deg> [--pages <spec>]",
          );
        summary = await cmdRotate(
          io,
          positional[0],
          positional[1],
          Number(deg),
          options.get("pages"),
        );
        break;
      }
      case "fill-form": {
        const fields = options.get("fields");
        if (positional.length !== 2 || !fields)
          throw new CliError(
            "fill-form requires: <in.pdf> <out.pdf> --fields <json|file.json>",
          );
        summary = await cmdFillForm(io, positional[0], positional[1], fields);
        break;
      }
      case "stamp": {
        const text = options.get("text");
        if (positional.length !== 2 || !text)
          throw new CliError(
            "stamp requires: <in.pdf> <out.pdf> --text <text> [--pages <spec>]",
          );
        summary = await cmdStamp(
          io,
          positional[0],
          positional[1],
          text,
          options.get("pages"),
        );
        break;
      }
      case "extract-text": {
        if (positional.length !== 2)
          throw new CliError("extract-text requires: <in.pdf> <out.txt>");
        summary = await cmdExtractText(io, positional[0], positional[1]);
        break;
      }
      default:
        throw new CliError(`Unknown command: ${command}\n\n${USAGE}`);
    }
    io.stdout(JSON.stringify(summary, null, 2));
    return 0;
  } catch (e) {
    io.stderr(
      JSON.stringify({
        command: command ?? null,
        error: e instanceof Error ? e.message : String(e),
      }),
    );
    return 1;
  }
}
