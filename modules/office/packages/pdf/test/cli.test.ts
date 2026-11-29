import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { runCli, type CliIo } from "../src/cli.js";

let dir: string;
let out: string[];
let err: string[];
let io: CliIo;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pdf-cli-"));
  out = [];
  err = [];
  io = {
    readFile: (p) => readFile(join(dir, p)),
    writeFile: (p, data) => writeFile(join(dir, p), data),
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  };
});

afterEach(() => rm(dir, { recursive: true, force: true }));

async function makePdf(
  name: string,
  texts: string[],
  withForm = false,
): Promise<string> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of texts) {
    const page = doc.addPage([400, 400]);
    page.drawText(text, { x: 40, y: 200, size: 24, font });
  }
  if (withForm) {
    const form = doc.getForm();
    const page = doc.getPage(0);
    const nameField = form.createTextField("name");
    nameField.addToPage(page, { x: 40, y: 300, width: 200, height: 20 });
    const agree = form.createCheckBox("agree");
    agree.addToPage(page, { x: 40, y: 260, width: 15, height: 15 });
    const color = form.createDropdown("color");
    color.addOptions(["red", "green", "blue"]);
    color.addToPage(page, { x: 40, y: 220, width: 100, height: 20 });
  }
  const path = join(dir, name);
  await writeFile(path, await doc.save());
  return name;
}

function lastJson(lines: string[]): Record<string, unknown> {
  return JSON.parse(lines[lines.length - 1]);
}

describe("runCli", () => {
  it("merge: combines PDFs and reports page count", async () => {
    await makePdf("a.pdf", ["A one", "A two"]);
    await makePdf("b.pdf", ["B one", "B two", "B three"]);
    const code = await runCli(["merge", "out.pdf", "a.pdf", "b.pdf"], io);
    expect(code).toBe(0);
    const summary = lastJson(out);
    expect(summary.pages).toBe(5);
    const merged = await PDFDocument.load(await readFile(join(dir, "out.pdf")));
    expect(merged.getPageCount()).toBe(5);
  });

  it("info: reports pages, metadata and form fields", async () => {
    await makePdf("form.pdf", ["hi"], true);
    const code = await runCli(["info", "form.pdf"], io);
    expect(code).toBe(0);
    const summary = lastJson(out);
    expect(summary.pages).toBe(1);
    expect(summary.formFieldCount).toBe(3);
    const names = (summary.formFields as { name: string }[]).map((f) => f.name);
    expect(names.sort()).toEqual(["agree", "color", "name"]);
  });

  it("split: writes one PDF per page", async () => {
    await makePdf("multi.pdf", ["p1", "p2", "p3"]);
    const code = await runCli(["split", "multi.pdf", "page"], io);
    expect(code).toBe(0);
    const summary = lastJson(out);
    expect(summary.outputs).toEqual(["page-1.pdf", "page-2.pdf", "page-3.pdf"]);
    for (const f of summary.outputs as string[]) {
      const d = await PDFDocument.load(await readFile(join(dir, f)));
      expect(d.getPageCount()).toBe(1);
    }
  });

  it("extract-pages: keeps only the requested pages", async () => {
    await makePdf("five.pdf", ["p1", "p2", "p3", "p4", "p5"]);
    const code = await runCli(
      ["extract-pages", "five.pdf", "sel.pdf", "--pages", "2-3,5"],
      io,
    );
    expect(code).toBe(0);
    const summary = lastJson(out);
    expect(summary.extractedPages).toEqual([2, 3, 5]);
    const d = await PDFDocument.load(await readFile(join(dir, "sel.pdf")));
    expect(d.getPageCount()).toBe(3);
  });

  it("rotate: rotates all pages or a subset", async () => {
    await makePdf("rot.pdf", ["p1", "p2"]);
    const code = await runCli(
      ["rotate", "rot.pdf", "rot-out.pdf", "--degrees", "90", "--pages", "1"],
      io,
    );
    expect(code).toBe(0);
    const d = await PDFDocument.load(await readFile(join(dir, "rot-out.pdf")));
    expect(d.getPage(0).getRotation().angle).toBe(90);
    expect(d.getPage(1).getRotation().angle).toBe(0);
  });

  it("fill-form: fills text field, checkbox and dropdown end to end", async () => {
    await makePdf("form.pdf", ["hi"], true);
    const fields = join(dir, "fields.json");
    await writeFile(
      fields,
      JSON.stringify({ name: "Ada Lovelace", agree: true, color: "green" }),
    );
    const code = await runCli(
      ["fill-form", "form.pdf", "filled.pdf", "--fields", "fields.json"],
      io,
    );
    expect(code).toBe(0);
    const summary = lastJson(out);
    expect(summary.filled).toEqual(
      expect.arrayContaining(["name", "agree", "color"]),
    );
    const d = await PDFDocument.load(await readFile(join(dir, "filled.pdf")));
    const form = d.getForm();
    expect(form.getTextField("name").getText()).toBe("Ada Lovelace");
    expect(form.getCheckBox("agree").isChecked()).toBe(true);
    expect(form.getDropdown("color").getSelected()).toEqual(["green"]);
  });

  it("fill-form: reports missing fields without failing", async () => {
    await makePdf("form.pdf", ["hi"], true);
    const code = await runCli(
      [
        "fill-form",
        "form.pdf",
        "filled.pdf",
        "--fields",
        '{"name":"x","nope":"y"}',
      ],
      io,
    );
    expect(code).toBe(0);
    const summary = lastJson(out);
    expect(summary.filled).toEqual(["name"]);
    expect(summary.missing).toEqual(["nope"]);
  });

  it("stamp + extract-text: stamped text is extractable end to end", async () => {
    await makePdf("doc.pdf", ["original content"]);
    expect(
      await runCli(
        ["stamp", "doc.pdf", "stamped.pdf", "--text", "CONFIDENTIAL"],
        io,
      ),
    ).toBe(0);
    const code = await runCli(
      ["extract-text", "stamped.pdf", "out.txt"],
      io,
    );
    expect(code).toBe(0);
    const text = await readFile(join(dir, "out.txt"), "utf8");
    expect(text).toContain("original content");
    // pdf.js itemizes rotated text into chunks, so match a prefix.
    expect(text).toMatch(/CONFIDENT/);
  });

  it("extract-text: writes per-page text and reports counts", async () => {
    await makePdf("t.pdf", ["hello world", "second page"]);
    const code = await runCli(["extract-text", "t.pdf", "t.txt"], io);
    expect(code).toBe(0);
    const summary = lastJson(out);
    expect(summary.pages).toBe(2);
    const text = await readFile(join(dir, "t.txt"), "utf8");
    expect(text).toContain("hello world");
    expect(text).toContain("second page");
  });

  it("errors: unknown command exits non-zero with JSON on stderr", async () => {
    const code = await runCli(["bogus"], io);
    expect(code).toBe(1);
    const e = lastJson(err);
    expect(e.command).toBe("bogus");
    expect(e.error).toMatch(/Unknown command/);
  });

  it("errors: out-of-range page spec exits non-zero", async () => {
    await makePdf("one.pdf", ["only"]);
    const code = await runCli(
      ["extract-pages", "one.pdf", "x.pdf", "--pages", "9"],
      io,
    );
    expect(code).toBe(1);
    const e = lastJson(err);
    expect(e.error).toMatch(/out of bounds/);
  });
});
