/**
 * Office format-switching policy (#149).
 * Ensures switching the format filter transitions away from mismatched editors
 * (e.g. DOCX -> XLSX / PPTX / PDF) while protecting unsaved changes.
 */

export function normalizeOfficeFormat(format) {
  const f = String(format || "").trim().toLowerCase();
  if (f === "excel" || f === "xlsx") return "excel";
  if (f === "docx" || f === "pptx" || f === "pdf") return f;
  return "";
}

export function isFormatMismatch(selectedFilter, activeDocFormat) {
  const filter = normalizeOfficeFormat(selectedFilter);
  if (!filter) return false;
  const active = normalizeOfficeFormat(activeDocFormat || "docx");
  return filter !== active;
}

export function planFormatSwitch({ selectedFilter, activeDoc, docs }) {
  const filter = normalizeOfficeFormat(selectedFilter);
  if (!filter) {
    return { action: "keep", targetFormat: "" };
  }
  if (activeDoc && !isFormatMismatch(filter, activeDoc.format || "docx")) {
    return { action: "keep", targetFormat: filter };
  }
  const list = Array.isArray(docs) ? docs : [];
  const match = list.find((d) => d && normalizeOfficeFormat(d.format || "docx") === filter);
  if (match) {
    return { action: "open", targetDocId: match.id, targetFormat: filter };
  }
  return { action: "empty", targetFormat: filter };
}

export function getFormatAiDefault(format) {
  const f = normalizeOfficeFormat(format);
  if (f === "excel") return "excel";
  if (f === "pptx") return "pptx";
  if (f === "pdf") return "pdf";
  return "docx";
}
