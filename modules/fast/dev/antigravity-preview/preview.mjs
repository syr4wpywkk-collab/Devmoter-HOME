import { MODELS, readHistory, appendHistory, clearHistory } from "./history.mjs";

const $ = id => document.getElementById(id);
const model = $("model"), prompt = $("prompt"), send = $("send"), stop = $("stop");
const status = $("status"), reply = $("reply"), history = $("history"), storageStatus = $("storage");
const storage = {
  getItem: key => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: key => localStorage.removeItem(key)
};
for (const item of MODELS) {
  const option = document.createElement("option");
  option.value = item.id;
  option.textContent = item.label;
  model.append(option);
}
let rows = readHistory(storage);
let busy = false;
let generation = 0;
let timer = null;
function renderHistory() {
  history.replaceChildren();
  for (const row of [...rows].reverse()) {
    const article = document.createElement("article");
    const meta = document.createElement("small");
    meta.textContent = MODELS.find(item => item.id === row.model).label + " / " + row.phase + " / " + new Date(row.at).toLocaleString("ja-JP");
    const q = document.createElement("p"); q.textContent = row.prompt;
    const a = document.createElement("p"); a.textContent = row.reply;
    article.append(meta, q, a);
    history.append(article);
  }
}
function renderSnapshot(snapshot) {
  if (!snapshot) return;
  reply.textContent = snapshot.text || "";
  status.textContent = ({ ready: "準備完了", running: "模擬実行中", cancelling: "停止要求中",
    completed: "完了", cancelled: "停止済み", failed: "失敗", closed: "終了", starting: "準備中" })[snapshot.phase] || "状態不明";
}
async function request(path, data) {
  const res = await fetch(path, data === undefined ? { cache: "no-store" } : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data)
  });
  if (!res.ok) throw new Error("Fixture request failed");
  return res.json();
}
async function poll(id) {
  try {
    const { snapshot } = await request("/fixture/state");
    if (busy && id === generation) renderSnapshot(snapshot);
  } catch { /* the final send response reports failures */ }
  if (busy && id === generation) timer = setTimeout(() => void poll(id), 120);
}
function lock(value) {
  busy = value; model.disabled = value; prompt.disabled = value;
  send.disabled = value; stop.disabled = !value; $("clear").disabled = value;
}
$("composer").addEventListener("submit", async event => {
  event.preventDefault();
  if (busy || !prompt.value.trim()) return;
  const text = prompt.value.trim(), chosen = model.value;
  const id = ++generation;
  lock(true);
  reply.textContent = ""; status.textContent = "準備中";
  const run = request("/fixture/send", { model: chosen });
  timer = setTimeout(() => void poll(id), 120);
  try {
    const { snapshot } = await run;
    renderSnapshot(snapshot);
    const result = appendHistory(storage, rows, {
      model: chosen, prompt: text, reply: snapshot.text, phase: snapshot.phase, at: Date.now()
    });
    rows = result.rows; renderHistory();
    storageStatus.textContent = result.saved ? "テスト履歴を保存しました" : "保存失敗：この画面内のみ保持しています";
    prompt.value = "";
  } catch {
    status.textContent = "通信失敗。入力は保持されています。";
  } finally {
    lock(false); clearTimeout(timer); ++generation;
  }
});
stop.addEventListener("click", async () => {
  if (!busy) return;
  stop.disabled = true;
  try { await request("/fixture/stop", {}); }
  catch { if (busy) { status.textContent = "停止要求に失敗"; stop.disabled = false; } }
});
$("clear").addEventListener("click", () => {
  if (busy || !confirm("このブラウザのテスト履歴を削除しますか？")) return;
  if (clearHistory(storage)) { rows = []; renderHistory(); storageStatus.textContent = "削除しました"; }
  else storageStatus.textContent = "削除に失敗しました";
});
renderHistory();
