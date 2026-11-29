# @devmoter/pdf

PDF utilities built on pdf-lib (creation/editing) and pdfjs-dist (text extraction).

## Node usage

`extractText(data)` uses PDF.js (`pdfjs-dist` v4). Under plain Node / vitest:

- Import the **legacy** build (`pdfjs-dist/legacy/build/pdf.mjs`); the modern
  build requires DOM APIs that Node lacks.
- Do **not** set `GlobalWorkerOptions.workerPort` or `workerSrc`. In Node,
  PDF.js disables its Web Worker and runs the parser in-process via its
  "fake worker", importing `pdf.worker.mjs` bundled next to `pdf.mjs`.
- `standardFontDataUrl` must be a **filesystem path** (not a `file://` URL):
  the Node font-data factory reads it with `fs`.

```ts
import { extractText } from "@devmoter/pdf";

const { pageCount, metadata, pages } = await extractText(bytes);
for (const page of pages) {
  console.log(page.page, page.text);   // items joined by line (y-proximity)
}
```
