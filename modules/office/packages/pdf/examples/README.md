# pdf-cli examples

Drive every PDF capability from the command line — no code required.

## Running the CLI

The package exposes a `pdf-cli` binary (built to `dist/bin.js`):

```sh
# from a built install
npx pdf-cli <command> ...

# or, straight from this package
npm run build
node dist/bin.js <command> ...

# or without a build step
npx tsx src/bin.ts <command> ...
```

Arguments are file paths; results are written to output paths. Every command
prints a JSON summary (counts, pages, fields) to stdout. Errors print a JSON
object to stderr and exit non-zero.

Run `node dist/bin.js --help` for the full reference.

## Commands

```sh
# Inspect a PDF: page count, metadata, AcroForm field inventory
pdf-cli info report.pdf

# Concatenate several PDFs into one
pdf-cli merge bundle.pdf part1.pdf part2.pdf part3.pdf

# One PDF per page: page-1.pdf, page-2.pdf, ...
pdf-cli split report.pdf page

# Keep only selected pages (1-based ranges, "1-3,5" or open-ended "4-")
pdf-cli extract-pages report.pdf chapter1.pdf --pages 1-3

# Rotate all pages, or a subset with --pages
pdf-cli rotate scan.pdf scan-upright.pdf --degrees 90
pdf-cli rotate scan.pdf scan-fix.pdf --degrees 180 --pages 2,4

# Fill an AcroForm from inline JSON or a JSON file
pdf-cli fill-form form.pdf filled.pdf --fields '{"name":"Ada","agree":true}'
pdf-cli fill-form form.pdf filled.pdf --fields values.json

# Stamp diagonal text on every page (or a subset)
pdf-cli stamp report.pdf watermarked.pdf --text CONFIDENTIAL

# Extract text (pdf.js), one block per page
pdf-cli extract-text report.pdf report.txt
```

## Generating a fixture

`demo.mjs` creates a small PDF with pdf-lib (including an AcroForm) and runs
each command against it:

```sh
node examples/demo.mjs /tmp/pdf-demo
```
