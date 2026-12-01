import { FRAMEWORKS, secretEnvName, type ApplicationManifest } from "../../../../packages/wrapper-contracts/src/index.ts";
import { escapeHtml, iconSvg, runtimeConfig, shellCsp, type FileMap } from "./common.ts";
import { SERVICE_WORKER_JS, SHELL_CSS, SHELL_JS } from "./shell-assets.ts";
import { SERVER_MJS } from "./server-asset.ts";
import { tauriProject } from "./tauri.ts";
import { electronProject } from "./electron.ts";
import { androidProject } from "./android.ts";
import { iosProject } from "./ios.ts";

export class GenerationError extends Error {}

export interface GenerateOptions {
  /** From the analyzer: false when the target forbids framing (CSP / X-Frame-Options). */
  frameAllowed: boolean | null;
  /** Fixed for reproducible output in tests. */
  generatedAt?: string;
}

function indexHtml(manifest: ApplicationManifest, csp: string): string {
  const name = escapeHtml(manifest.name);
  const sandbox = ["allow-scripts", "allow-same-origin", "allow-forms"];
  if (manifest.ui.externalLinks === "open-browser") sandbox.push("allow-popups", "allow-popups-to-escape-sandbox");
  if (manifest.ui.downloads === "allow") sandbox.push("allow-downloads");
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="${manifest.ui.themeColor}">
<title>${name}</title>
<link rel="manifest" href="manifest.webmanifest">
<link rel="icon" href="icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="shell.css">
<script src="shell.js" defer></script>
</head>
<body>
<header>
<h1 id="app-name">${name}</h1>
<button type="button" id="home">ホーム</button>
<button type="button" id="reload">再読み込み</button>
<nav id="shortcuts" aria-label="ショートカット"></nav>
</header>
<main>
<iframe id="frame" title="${name}" hidden sandbox="${sandbox.join(" ")}" referrerpolicy="strict-origin-when-cross-origin" allow=""></iframe>
<section id="fallback" hidden>
<h2>このサービスはアプリ内に埋め込めません</h2>
<p class="muted">対象サイトが埋め込みを禁止しています（CSP frame-ancestors / X-Frame-Options）。ブラウザで開くか、デスクトップ版（Tauri / Electron）を使ってください。</p>
<a class="button" id="open-external" hidden target="_blank" rel="noopener noreferrer">ブラウザで開く</a>
</section>
<section id="api" hidden>
<h2>API 操作</h2>
<div id="operations"></div>
<div id="result" aria-live="polite"></div>
</section>
<aside id="bookmarks" hidden aria-label="ブックマーク">
<h2>ブックマーク</h2>
<ul id="bookmark-list"></ul>
<form id="bookmark-form">
<label>タイトル <input name="title" maxlength="200"></label>
<label>URL <input name="url" type="url" required></label>
<button type="submit">追加</button>
<p id="bookmark-error" class="error" role="alert"></p>
</form>
</aside>
</main>
</body>
</html>
`;
}

function readme(manifest: ApplicationManifest, hasServer: boolean): string {
  const lines = [
    `# ${manifest.name}`, "",
    `DevMoter Wrapper が生成したアプリです（モード: ${manifest.mode}）。このソースコードは利用者のものです。DevMoter のサーバーは不要で、外部公開もしません。`, "",
    "## ローカルで動かす", "",
    hasServer ? "```sh\nnode --disable-warning=ExperimentalWarning server.mjs   # http://127.0.0.1:4173/\n```" : "```sh\nnode server.mjs   # http://127.0.0.1:4173/ （静的ファイルのみ配信）\n```",
    "", "サーバーは 127.0.0.1 にのみ待ち受けます。Node.js 22.18 以上が必要です。", "",
    "## 許可されたオリジン", "", ...manifest.network.allowedOrigins.map((o) => `- ${o}`), ""
  ];
  if (manifest.secrets.length) {
    lines.push("## シークレット", "", "値はファイルに書かず、環境変数で渡します。ブラウザには渡りません。", "", ...manifest.secrets.map((s) => `- \`${secretEnvName(s)}\`: ${s.purpose}`), "");
  }
  if (manifest.platforms.includes("tauri")) lines.push("## Tauri デスクトップ版", "", "`desktop/tauri/BUILD.md` を参照。", "");
  if (manifest.platforms.includes("electron")) lines.push("## Electron デスクトップ版", "", "`desktop/electron/BUILD.md` を参照。", "");
  if (manifest.platforms.includes("android")) lines.push("## Android 版（APK）", "", "`mobile/android/BUILD.md` を参照。", "");
  if (manifest.platforms.includes("ios")) lines.push("## iOS 版（Xcode / IPA）", "", "`mobile/ios/BUILD.md` を参照。", "");
  lines.push("## ライセンス", "", manifest.license.app, ...manifest.license.notices.map((n) => `- ${n}`), "");
  return lines.join("\n");
}

export function dependencyReport(manifest: ApplicationManifest): string {
  const rows = manifest.dependencies.map((d) => `| ${d.name} | ${d.version} | ${d.license} | ${d.source} |`);
  const notes = manifest.dependencies.map((d) => FRAMEWORKS.find((f) => f.name === d.name)?.licenseNote).filter(Boolean);
  return ["# 依存関係とライセンス", "", "| 名前 | バージョン | ライセンス | 入手元 |", "| --- | --- | --- | --- |", ...rows, "", ...notes.map((n) => `- ${n}`), "",
    "生成されたシェル（public/、server.mjs）は外部パッケージに依存しません。", ""].join("\n");
}

/** Deterministic code generation from a validated, approved manifest. */
export function generateApp(manifest: ApplicationManifest, options: GenerateOptions): FileMap {
  if (!["simple-wrapper", "enhanced-wrapper", "api-native"].includes(manifest.mode)) throw new GenerationError(`generation mode ${manifest.mode} is designed but not implemented in this MVP`);
  if (manifest.mode === "api-native" && manifest.platforms.some((p) => p !== "pwa")) throw new GenerationError("API Native apps are generated as PWA only in this MVP (desktop builds need the local gateway)");
  if (manifest.mode !== "api-native" && !manifest.target.url) throw new GenerationError("a target URL is required for wrapper modes");
  const framed = manifest.mode !== "api-native" && options.frameAllowed !== false;
  const csp = shellCsp(manifest, framed);
  const hasServer = manifest.backend.framework !== "none";
  const files: FileMap = {
    "public/index.html": indexHtml(manifest, csp),
    "public/shell.js": SHELL_JS,
    "public/shell.css": SHELL_CSS,
    "public/sw.js": SERVICE_WORKER_JS,
    "public/csp.txt": `${csp}\n`,
    "public/icon.svg": iconSvg(manifest),
    "public/config.json": `${JSON.stringify(runtimeConfig(manifest, framed), null, 2)}\n`,
    "public/manifest.webmanifest": `${JSON.stringify({
      name: manifest.name, short_name: manifest.name.slice(0, 12), id: `./?app=${manifest.id}`, start_url: "./", scope: "./", display: "standalone",
      theme_color: manifest.ui.themeColor, background_color: manifest.ui.backgroundColor,
      icons: [{ src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }]
    }, null, 2)}\n`,
    "server.mjs": SERVER_MJS,
    "wrapper.manifest.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "package.json": `${JSON.stringify({ name: manifest.id, version: manifest.version, private: true, type: "module", engines: { node: ">=22.18" }, scripts: { start: "node --disable-warning=ExperimentalWarning server.mjs" } }, null, 2)}\n`,
    "README.md": readme(manifest, hasServer),
    "DEPENDENCIES.md": dependencyReport(manifest),
    "GENERATED.json": `${JSON.stringify({ generator: "devmoter-wrapper", generatorVersion: "0.1.0", generatedAt: options.generatedAt ?? new Date().toISOString(), mode: manifest.mode, frameAllowed: options.frameAllowed }, null, 2)}\n`
  };
  if (manifest.platforms.includes("tauri")) Object.assign(files, tauriProject(manifest, csp));
  if (manifest.platforms.includes("electron")) Object.assign(files, electronProject(manifest));
  if (manifest.platforms.includes("android")) Object.assign(files, androidProject(manifest));
  if (manifest.platforms.includes("ios")) Object.assign(files, iosProject(manifest));
  return files;
}
