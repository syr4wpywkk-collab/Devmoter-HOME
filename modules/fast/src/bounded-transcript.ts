import { t } from "./i18n";

const TRUNCATION_CLASS = "devmoter-transcript-truncated";

export function enforceTranscriptLimit(
  container: HTMLElement,
  maxNodes = 500,
  options: { protect?: (node: Element) => boolean } = {}
) {
  const contentNodes = Array.from(container.children)
    .filter(node => !node.classList.contains(TRUNCATION_CLASS));

  const overflow = Math.max(0, contentNodes.length - maxNodes);
  if (!overflow) return 0;

  const protect = options.protect ?? (() => false);
  const removalCandidates = contentNodes.filter(node => !protect(node));
  const removeCount = Math.min(overflow, removalCandidates.length);
  if (!removeCount) return 0;

  for (const node of removalCandidates.slice(0, removeCount)) node.remove();

  let notice = container.querySelector<HTMLElement>(`.${TRUNCATION_CLASS}`);
  if (!notice) {
    notice = container.ownerDocument.createElement("div");
    notice.className = TRUNCATION_CLASS;
    notice.setAttribute("role", "status");
    container.prepend(notice);
  }

  const previous = Number(notice.dataset.trimmed || 0);
  const total = previous + removeCount;
  notice.dataset.trimmed = String(total);
  notice.textContent = t("common.transcriptTruncated", { count: total, limit: maxNodes });
  return removeCount;
}
