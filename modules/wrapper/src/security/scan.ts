import { looksLikeSecretValue, validateManifest, type ApplicationManifest } from "../../../../packages/wrapper-contracts/src/index.ts";
import type { FileMap } from "../generator/common.ts";

export interface Finding {
  severity: "block" | "warn" | "info";
  rule: string;
  message: string;
  file?: string;
}

/**
 * Deterministic gate on generated output, run before anything is written as a
 * build. Any `block` finding fails the build; nothing is executed by this scan.
 */
export function scanGenerated(manifest: ApplicationManifest, files: FileMap, secretValues: string[] = []): Finding[] {
  const findings: Finding[] = [];
  for (const issue of validateManifest(manifest)) findings.push({ severity: "block", rule: "manifest", message: `${issue.path}: ${issue.message}` });
  for (const [file, content] of Object.entries(files)) {
    if (file.startsWith("/") || file.split("/").includes("..")) findings.push({ severity: "block", rule: "path", message: "file path escapes the app directory", file });
    if (looksLikeSecretValue(content)) findings.push({ severity: "block", rule: "secret-value", message: "content looks like a credential value", file });
    for (const value of secretValues) if (value.length >= 8 && content.includes(value)) findings.push({ severity: "block", rule: "secret-leak", message: "a configured secret value appears in generated output", file });
  }
  const csp = files["public/csp.txt"] ?? "";
  if (!csp) findings.push({ severity: "block", rule: "csp", message: "shell has no Content Security Policy", file: "public/csp.txt" });
  if (/unsafe-inline|unsafe-eval/.test(csp)) findings.push({ severity: "block", rule: "csp", message: "CSP allows unsafe-inline / unsafe-eval", file: "public/csp.txt" });
  if (/frame-src[^;]*\*/.test(csp)) findings.push({ severity: "block", rule: "csp", message: "CSP frame-src allows any origin", file: "public/csp.txt" });
  const html = files["public/index.html"] ?? "";
  if (/allow-top-navigation|allow-modals|allow-pointer-lock/.test(html)) findings.push({ severity: "block", rule: "iframe-sandbox", message: "iframe sandbox grants navigation of the shell or other unneeded powers", file: "public/index.html" });
  const server = files["server.mjs"] ?? "";
  if (server && !/const HOST = "127\.0\.0\.1";/.test(server)) findings.push({ severity: "block", rule: "exposure", message: "local server must bind 127.0.0.1 only", file: "server.mjs" });
  const electron = files["desktop/electron/main.js"];
  if (electron !== undefined) {
    for (const needle of ["contextIsolation: true", "nodeIntegration: false", "sandbox: true", "webviewTag: false"]) {
      if (!electron.includes(needle)) findings.push({ severity: "block", rule: "electron-webpreferences", message: `missing ${needle}`, file: "desktop/electron/main.js" });
    }
    if (/preload\s*:|ipcMain|contextBridge/.test(electron)) findings.push({ severity: "block", rule: "electron-ipc", message: "remote content must not get a preload or IPC bridge", file: "desktop/electron/main.js" });
  }
  const capabilities = files["desktop/tauri/src-tauri/capabilities/default.json"];
  if (capabilities !== undefined) {
    const cap = JSON.parse(capabilities) as { permissions?: unknown[]; remote?: unknown };
    if ((cap.permissions ?? []).length > 0 || cap.remote) findings.push({ severity: "block", rule: "tauri-capabilities", message: "remote content must not be granted Tauri permissions", file: "desktop/tauri/src-tauri/capabilities/default.json" });
    const conf = JSON.parse(files["desktop/tauri/src-tauri/tauri.conf.json"] ?? "{}") as { app?: { withGlobalTauri?: boolean } };
    if (conf.app?.withGlobalTauri) findings.push({ severity: "block", rule: "tauri-global", message: "withGlobalTauri exposes the API to page scripts", file: "desktop/tauri/src-tauri/tauri.conf.json" });
  }
  if (manifest.network.allowedOrigins.some((o) => o.startsWith("http://"))) findings.push({ severity: "warn", rule: "plain-http", message: "an allowed origin uses plain HTTP" });
  const activityFile = Object.keys(files).find((f) => f.startsWith("mobile/android/") && f.endsWith("/MainActivity.java"));
  if (activityFile) {
    const src = files[activityFile];
    for (const needle of ["setAllowFileAccess(false)", "setAllowContentAccess(false)", "MIXED_CONTENT_NEVER_ALLOW", "shouldOverrideUrlLoading", "request.deny()"]) {
      if (!src.includes(needle)) findings.push({ severity: "block", rule: "android-webview", message: `missing ${needle}`, file: activityFile });
    }
    if (/addJavascriptInterface|setAllowUniversalAccessFromFileURLs|setAllowFileAccessFromFileURLs|MIXED_CONTENT_ALWAYS_ALLOW/.test(src)) findings.push({ severity: "block", rule: "android-bridge", message: "remote content must not get a JavaScript bridge or file access", file: activityFile });
    const androidManifest = files["mobile/android/app/src/main/AndroidManifest.xml"] ?? "";
    if (!androidManifest.includes('android:allowBackup="false"') || /usesCleartextTraffic="true"/.test(androidManifest)) findings.push({ severity: "block", rule: "android-manifest", message: "allowBackup must be false and cleartext must be limited by network_security_config", file: "mobile/android/app/src/main/AndroidManifest.xml" });
    const perms = [...androidManifest.matchAll(/uses-permission android:name="([^"]+)"/g)].map((m) => m[1]);
    if (perms.some((p) => p !== "android.permission.INTERNET")) findings.push({ severity: "block", rule: "android-permissions", message: `unexpected Android permissions: ${perms.join(", ")}`, file: "mobile/android/app/src/main/AndroidManifest.xml" });
  }
  const iosController = Object.keys(files).find((f) => f.startsWith("mobile/ios/") && f.endsWith("/WebViewController.swift"));
  if (iosController) {
    const src = files[iosController];
    if (/WKScriptMessageHandler|addScriptMessageHandler|allowFileAccessFromFileURLs|allowUniversalAccessFromFileURLs|loadFileURL/.test(src)) findings.push({ severity: "block", rule: "ios-bridge", message: "remote content must not get a script message bridge or file access", file: iosController });
    for (const needle of ["decidePolicyFor navigationAction", "decisionHandler(.cancel)", "decisionHandler(.deny)"]) {
      if (!src.includes(needle)) findings.push({ severity: "block", rule: "ios-webview", message: `missing ${needle}`, file: iosController });
    }
    const plist = Object.entries(files).find(([f]) => f.startsWith("mobile/ios/") && f.endsWith("/Info.plist"))?.[1] ?? "";
    if (/NSAllowsArbitraryLoads/.test(plist)) findings.push({ severity: "block", rule: "ios-ats", message: "App Transport Security must not be disabled globally" });
  }
  if (manifest.platforms.includes("electron")) findings.push({ severity: "info", rule: "electron-size", message: "Electron bundles Chromium; each app is ~100 MB+" });
  return findings;
}

export const SECURITY_MECHANISMS = [
  { id: "manifest-validation", label: "Manifest 検証", detail: "実行前に全項目を検証し、不明な権限・オリジン・公開設定を拒否" },
  { id: "approval-hash", label: "承認ハッシュ", detail: "承認した Manifest の SHA-256 と一致しない限りビルド・起動しない" },
  { id: "permission-escalation", label: "権限追加の再承認", detail: "権限・オリジン・シークレット・公開範囲の追加は再承認が必要" },
  { id: "generated-scan", label: "生成物の静的検査", detail: "CSP、iframe sandbox、Electron / Tauri 設定、シークレット混入を検査" },
  { id: "sandbox", label: "サンドボックス実行", detail: "bubblewrap（環境変数クリア・ホーム非公開）で検査とアプリサーバーを実行。使えない場合は拒否" },
  { id: "loopback", label: "ループバック限定", detail: "Wrapper とアプリは 127.0.0.1 のみ。外部公開は未実装で設定不可" },
  { id: "network-policy", label: "取得先ネットワーク制限", detail: "解析時はメタデータ・リンクローカル等を拒否し、私設ネットワークは明示許可時のみ" },
  { id: "secret-broker", label: "シークレット参照", detail: "Manifest には env: 参照または broker:lease 参照のみ。値はゲートウェイのプロセス環境にだけ渡す" },
  { id: "security-agent-gate", label: "Security Agent 防御ゲート", detail: "設定時は変更・実行操作を service:wrapper として確認。到達不能なら拒否し、肯定判断をキャッシュしない" },
  { id: "security-agent-broker", label: "Secret Broker lease", detail: "broker:lease は目的・宛先・操作が一致する value lease のみ使用。値は Manifest・生成物・ログに書かない" }
] as const;
