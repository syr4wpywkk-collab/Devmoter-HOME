// End-to-end demo of the pdf-cli commands.
// Usage: node examples/demo.mjs [output-dir]
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts } from "pdf-lib";

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(here, "..", "dist", "bin.js");
const dir = process.argv[2] ?? mkdtempSync(join(tmpdir(), "pdf-demo-"));

// Build a fixture PDF with an AcroForm.
const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
for (const text of ["Page one", "Page two", "Page three"]) {
  const page = doc.addPage([400, 400]);
  page.drawText(text, { x: 40, y: 200, size: 24, font });
}
const form = doc.getForm();
const nameField = form.createTextField("name");
nameField.addToPage(doc.getPage(0), { x: 40, y: 300, width: 200, height: 20 });
const agree = form.createCheckBox("agree");
agree.addToPage(doc.getPage(0), { x: 40, y: 260, width: 15, height: 15 });
writeFileSync(join(dir, "demo.pdf"), await doc.save());

const pdf = (...args) => {
  console.log(`$ pdf ${args.join(" ")}`);
  try {
    console.log(execFileSync("node", [bin, ...args], { cwd: dir, encoding: "utf8" }));
  } catch (e) {
    console.error("stderr:", e.stderr);
  }
};

pdf("info", "demo.pdf");
pdf("merge", "merged.pdf", "demo.pdf", "demo.pdf");
pdf("split", "merged.pdf", "page");
pdf("extract-pages", "demo.pdf", "first-two.pdf", "--pages", "1-2");
pdf("rotate", "demo.pdf", "rotated.pdf", "--degrees", "90", "--pages", "1");
pdf("fill-form", "demo.pdf", "filled.pdf", "--fields", '{"name":"Ada","agree":true}');
pdf("stamp", "demo.pdf", "stamped.pdf", "--text", "DRAFT");
pdf("extract-text", "stamped.pdf", "text.txt");

console.log(`Artifacts written to ${dir}`);
