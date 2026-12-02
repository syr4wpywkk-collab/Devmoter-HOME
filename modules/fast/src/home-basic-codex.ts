import { fastAppPath } from "./home-mount-paths.mjs";
import { mountCodexRemote } from "./codex";

export async function mountHomeBasicCodex(root: HTMLElement): Promise<void> {
  // No native HOME shell or other FAST surfaces are mounted in this slice.
  root.replaceChildren();
  const bar = document.createElement("div");
  bar.style.cssText = "display:flex;align-items:center;gap:12px;padding:8px 12px;flex-wrap:wrap";
  const back = document.createElement("a");
  back.href = "/";
  back.textContent = "← HOME";
  const label = document.createElement("span");
  label.textContent = "FAST・Codex 基本操作（試験版）";
  const signIn = document.createElement("a");
  signIn.href = "/apps/fast/login.html";
  signIn.textContent = "FAST サインイン";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.textContent = "接続を確認しています…";
  bar.append(back, label, signIn);
  const content = document.createElement("div");
  root.append(bar, status, content);
  root.style.cssText = "display:flex;flex-direction:column;height:var(--dm-viewport-height,100dvh);min-height:0";
  content.style.cssText = "flex:1;min-height:0;position:relative;overflow:hidden";
  const get = (p: string) => fetch(fastAppPath(p), { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(10000) });
  let controller: ReturnType<typeof mountCodexRemote> | null = null;
  let lastOnline = false, checking = false;
  async function sync() {
    if (checking) return;
    checking = true;
    try {
      const auth = await get("/api/auth/status");
      if (auth.status === 401 || auth.status === 403) {
        controller?.setOnline(false); lastOnline = false;
        status.textContent = "HOMEへの再サインインが必要です。";
        return;
      }
      if (!auth.ok) throw new Error("auth");
      const data = await auth.json();
      if (!data.authenticated || data.stepUpRequired) {
        controller?.setOnline(false); lastOnline = false;
        status.textContent = "FASTの既存認証を完了してください。";
        return;
      }
      const health = await get("/api/codex/health");
      const info = await health.json();
      const online = health.ok && info.online === true;
      if (!controller) {
        document.body.classList.add("codex-mode");
        controller = mountCodexRemote(content);
        // Keep the existing Codex transcript/composer/history. Unconnected
        // surfaces must not present controls as if they were usable.
        for (const id of ["cxAgentSwitchButton", "cxProjectsNav", "cxPluginsQuick", "cxIntegrationsNav",
          "cxDevWorkflowsNav", "cxPlus", "cxVoice", "cxModelTop", "cxReasoningTop", "cxTitleButton",
          "cxAcceptApproval", "cxAcceptSessionApproval"]) {
          const el = content.querySelector<HTMLElement>("#" + id);
          if (el) { el.style.display = "none"; if (el instanceof HTMLButtonElement) el.disabled = true; }
        }
      }
      if (online !== lastOnline) controller.setOnline(online);
      lastOnline = online;
      status.textContent = online ? "テキスト・履歴・停止のみ。承認・設定・添付はホストで操作。" : "Codexに接続できません。";
    } catch {
      controller?.setOnline(false); lastOnline = false;
      status.textContent = "FASTに接続できません。設定・ビルド・認証を確認してください。";
    } finally { checking = false; }
  }
  void sync();
  window.setInterval(() => { if (!document.hidden) void sync(); }, 15000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void sync(); });
}
