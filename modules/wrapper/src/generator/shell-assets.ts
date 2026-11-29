// Static shell code shared by every generated PWA. It is not templated: per-app
// values come from config.json, so nothing from a manifest or a fetched page is
// ever spliced into script source.

export const SHELL_JS = String.raw`"use strict";
const $ = (sel) => document.querySelector(sel);
function el(tag, attrs, text) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}
function allowed(url, cfg) {
  try { return cfg.allowedOrigins.includes(new URL(url).origin); } catch { return false; }
}
async function api(path, init) {
  const res = await fetch(path, Object.assign({ headers: { "content-type": "application/json", "x-wrapper-app": "1" } }, init));
  if (!res.ok) throw new Error((await res.text()).slice(0, 200));
  return res.status === 204 ? null : res.json();
}
async function main() {
  const cfg = await (await fetch("config.json")).json();
  document.title = cfg.name;
  $("#app-name").textContent = cfg.name;
  const frame = $("#frame");
  const fallback = $("#fallback");
  const shortcuts = $("#shortcuts");
  for (const s of cfg.shortcuts) {
    if (!allowed(s.url, cfg)) continue;
    const b = el("button", { type: "button" }, s.name);
    b.addEventListener("click", () => open(s.url));
    shortcuts.append(b);
  }
  function open(url) {
    if (!allowed(url, cfg)) return;
    if (cfg.framed) frame.src = url;
    else if (cfg.externalLinks === "open-browser") window.open(url, "_blank", "noopener,noreferrer");
  }
  if (cfg.mode === "api-native") return apiNative(cfg);
  if (cfg.framed && cfg.targetUrl) {
    frame.hidden = false;
    frame.src = cfg.targetUrl;
  } else {
    fallback.hidden = false;
    const link = $("#open-external");
    if (cfg.targetUrl && cfg.externalLinks === "open-browser") { link.href = cfg.targetUrl; link.hidden = false; }
  }
  $("#reload").addEventListener("click", () => { if (cfg.framed && cfg.targetUrl) frame.src = frame.src; });
  $("#home").addEventListener("click", () => cfg.targetUrl && open(cfg.targetUrl));
  if (cfg.bookmarks) bookmarks(cfg, open);
}
async function bookmarks(cfg, open) {
  const panel = $("#bookmarks");
  panel.hidden = false;
  const list = $("#bookmark-list");
  const form = $("#bookmark-form");
  async function render() {
    list.replaceChildren();
    const items = await api("__wrapper/data/bookmarks");
    for (const item of items) {
      const li = el("li");
      const go = el("button", { type: "button" }, item.title);
      go.addEventListener("click", () => open(item.url));
      const del = el("button", { type: "button", "aria-label": "削除: " + item.title }, "削除");
      del.addEventListener("click", async () => { await api("__wrapper/data/bookmarks/" + encodeURIComponent(item.id), { method: "DELETE" }); render(); });
      li.append(go, del);
      list.append(li);
    }
    if (!items.length) list.append(el("li", { class: "muted" }, "ブックマークはまだありません"));
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const url = String(data.get("url") || "");
    if (!allowed(url, cfg)) { $("#bookmark-error").textContent = "許可されたオリジンの URL のみ保存できます"; return; }
    $("#bookmark-error").textContent = "";
    await api("__wrapper/data/bookmarks", { method: "POST", body: JSON.stringify({ title: String(data.get("title") || url), url }) });
    form.reset();
    render();
  });
  render().catch((e) => { $("#bookmark-error").textContent = String(e.message); });
}
async function apiNative(cfg) {
  const panel = $("#api");
  panel.hidden = false;
  $("#reload").hidden = true;
  $("#home").hidden = true;
  const nav = $("#operations");
  const out = $("#result");
  for (const op of cfg.operations) {
    const b = el("button", { type: "button" }, op.summary || op.path);
    b.addEventListener("click", async () => {
      out.replaceChildren(el("p", { class: "muted" }, "読み込み中…"));
      try {
        const data = await api("__wrapper/api/" + encodeURIComponent(op.id));
        out.replaceChildren(render(data));
      } catch (e) {
        out.replaceChildren(el("p", { class: "error" }, "取得できませんでした: " + e.message));
      }
    });
    nav.append(b);
  }
}
function render(data) {
  const rows = Array.isArray(data) ? data : data && typeof data === "object" ? (Object.values(data).find(Array.isArray) || [data]) : [{ value: data }];
  if (!rows.length) return el("p", { class: "muted" }, "データがありません");
  const cols = [...new Set(rows.slice(0, 50).flatMap((r) => (r && typeof r === "object" ? Object.keys(r) : ["value"])))].slice(0, 8);
  const table = el("table");
  const head = el("tr");
  for (const c of cols) head.append(el("th", { scope: "col" }, c));
  const thead = el("thead");
  thead.append(head);
  table.append(thead);
  const body = el("tbody");
  for (const r of rows.slice(0, 200)) {
    const tr = el("tr");
    for (const c of cols) {
      const v = r && typeof r === "object" ? r[c] : r;
      tr.append(el("td", {}, v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v).slice(0, 120) : String(v)));
    }
    body.append(tr);
  }
  table.append(body);
  return table;
}
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
main().catch((e) => { document.body.textContent = "起動に失敗しました: " + e.message; });
`;

export const SHELL_CSS = `:root { color-scheme: dark; --canvas: #191f1c; --panel: #232a26; --line: #3a4540; --text: #edf4ef; --muted: #b5c0b9; --accent: #92c3b4; --danger: #e8a39b; }
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; background: var(--canvas); color: var(--text); font: 14px/1.5 system-ui, "Hiragino Sans", "Noto Sans JP", sans-serif; }
body { display: grid; grid-template-rows: auto 1fr; }
header { display: flex; align-items: center; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--line); background: var(--panel); }
header h1 { font-size: 14px; font-weight: 600; margin: 0 12px 0 0; }
#shortcuts { display: flex; gap: 4px; overflow-x: auto; }
button, a.button { font: inherit; color: var(--text); background: transparent; border: 1px solid var(--line); border-radius: 4px; padding: 4px 10px; cursor: pointer; text-decoration: none; }
button:hover, a.button:hover { border-color: var(--accent); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
main { display: grid; grid-template-columns: 1fr auto; min-height: 0; }
iframe { width: 100%; height: 100%; border: 0; background: #fff; }
#fallback, #api { padding: 24px; max-width: 960px; }
#bookmarks { width: 280px; border-left: 1px solid var(--line); padding: 12px; overflow-y: auto; background: var(--panel); }
#bookmarks h2, #api h2 { font-size: 13px; margin: 0 0 8px; color: var(--muted); font-weight: 600; }
#bookmark-list { list-style: none; padding: 0; margin: 0 0 12px; display: grid; gap: 4px; }
#bookmark-list li { display: flex; gap: 4px; }
#bookmark-list li button:first-child { flex: 1; text-align: left; }
form { display: grid; gap: 6px; }
input { font: inherit; color: var(--text); background: var(--canvas); border: 1px solid var(--line); border-radius: 4px; padding: 4px 8px; }
#operations { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 16px; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
.muted { color: var(--muted); }
.error { color: var(--danger); }
[hidden] { display: none !important; }
@media (max-width: 720px) { main { grid-template-columns: 1fr; } #bookmarks { width: auto; border-left: 0; border-top: 1px solid var(--line); } }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
`;

// Caches only the shell; the target site's own content is never cached by Wrapper.
export const SERVICE_WORKER_JS = `"use strict";
const CACHE = "wrapper-shell-v1";
const SHELL = ["./", "index.html", "shell.js", "shell.css", "config.json", "icon.svg", "manifest.webmanifest"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || url.pathname.includes("/__wrapper/")) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
`;
