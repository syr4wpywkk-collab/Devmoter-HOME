# devmoter-office

Office format engines for DevMoter, built on permissively-licensed libraries.

- `packages/pptx` — PowerPoint (.pptx) generation + editing.
  Generation: PptxGenJS (MIT). Editing: OOXML (zip + XML) layer over JSZip (MIT).
  AI generation = an LLM emits a slide-spec / deck-plan JSON, this package renders it.
- `packages/pdf` — PDF viewing support + manipulation.
  Manipulation: pdf-lib (MIT). Text extraction / rendering: PDF.js (Apache-2.0).

This project's own code is All Rights Reserved (see LICENSE); the libraries
above keep their own licenses.
