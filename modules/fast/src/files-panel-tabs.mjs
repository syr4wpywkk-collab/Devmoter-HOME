// Presentation-only migration contract, not an authorization check.
const LEGACY_TABS = Object.freeze(["files", "outputs", "preview", "models"]);
const FINAL_TABS = Object.freeze(["files", "outputs"]);

// These flags must come from code-owned integration state, not localStorage.
// Do not enable either until the corresponding replacement UI is verified.
export function filesPanelTabs(migration) {
  return migration?.browserMoved === true && migration?.settingsMoved === true
    ? FINAL_TABS
    : LEGACY_TABS;
}

export function normalizeFilesPanelTab(value, migration) {
  const tabs = filesPanelTabs(migration);
  return tabs.includes(value) ? value : "files";
}
