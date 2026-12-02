// Allowlist of technologies the Architecture Engine (and any AI model behind it)
// may propose. Anything not listed here is rejected by `verifyStack`.
// License facts were checked against each project's repository LICENSE file
// when this list was written; `licenseCheckedAt` records the day.

export type FrameworkCategory = "frontend" | "desktop" | "mobile" | "backend" | "database";

export type FrameworkId =
  | "vanilla-ts" | "react" | "vue" | "svelte" | "existing-webview"
  | "pwa" | "tauri" | "electron"
  | "android" | "ios" | "capacitor" | "react-native"
  | "node" | "hono" | "fastify" | "fastapi" | "axum"
  | "sqlite" | "postgresql" | "duckdb" | "valkey";

export type HostPlatform = "web" | "linux" | "windows" | "macos" | "android" | "ios";

export interface FrameworkEntry {
  id: FrameworkId;
  name: string;
  category: FrameworkCategory;
  license: string;
  /** True when every license option is MIT, or MIT is one of the offered options. */
  mitCompatible: boolean;
  /** Why a non-MIT entry is allowed and what distribution requires. */
  licenseNote?: string;
  source: string;
  /** Exact version when Wrapper pins one, otherwise the resolution/availability rule. */
  version?: string;
  licenseCheckedAt: string;
  targets: HostPlatform[];
  /** Toolchain binaries a local build needs. */
  toolchain: string[];
  /** Implemented by the current Wrapper generator (vs. allowed but not generated yet). */
  generator: "implemented" | "export-only" | "planned";
}

export const FRAMEWORKS: readonly FrameworkEntry[] = Object.freeze([
  { id: "vanilla-ts", name: "Vanilla TypeScript", category: "frontend", license: "n/a (no dependency)", mitCompatible: true, source: "-", licenseCheckedAt: "2026-11-30", targets: ["web"], toolchain: [], generator: "implemented" },
  { id: "react", name: "React", category: "frontend", license: "MIT", mitCompatible: true, source: "https://github.com/facebook/react", licenseCheckedAt: "2026-11-30", targets: ["web"], toolchain: ["node"], generator: "planned" },
  { id: "vue", name: "Vue", category: "frontend", license: "MIT", mitCompatible: true, source: "https://github.com/vuejs/core", licenseCheckedAt: "2026-11-30", targets: ["web"], toolchain: ["node"], generator: "planned" },
  { id: "svelte", name: "Svelte", category: "frontend", license: "MIT", mitCompatible: true, source: "https://github.com/sveltejs/svelte", licenseCheckedAt: "2026-11-30", targets: ["web"], toolchain: ["node"], generator: "planned" },
  { id: "existing-webview", name: "Existing web page in a WebView", category: "frontend", license: "target service terms apply", mitCompatible: true, source: "-", licenseCheckedAt: "2026-11-30", targets: ["web", "linux", "windows", "macos", "android", "ios"], toolchain: [], generator: "implemented" },
  { id: "pwa", name: "Progressive Web App", category: "desktop", license: "n/a (web standard)", mitCompatible: true, source: "https://www.w3.org/TR/appmanifest/", licenseCheckedAt: "2026-11-30", version: "web-standard runtime (no package)", targets: ["web", "linux", "windows", "macos", "android"], toolchain: [], generator: "implemented" },
  { id: "tauri", name: "Tauri 2", category: "desktop", license: "MIT OR Apache-2.0", mitCompatible: true, licenseNote: "Dual licensed; Wrapper uses it under MIT. Bundled system WebView (WebKitGTK/WebView2/WKWebView) keeps its own license.", source: "https://github.com/tauri-apps/tauri", licenseCheckedAt: "2026-11-30", version: "2.x compatible release requirement (Cargo resolves exact crate)", targets: ["linux", "windows", "macos", "android", "ios"], toolchain: ["cargo", "rustc"], generator: "export-only" },
  { id: "electron", name: "Electron", category: "desktop", license: "MIT", mitCompatible: true, licenseNote: "Ships Chromium; redistributed binaries carry Chromium's third-party notices (LICENSES.chromium.html).", source: "https://github.com/electron/electron", licenseCheckedAt: "2026-11-30", version: "45.5.0", targets: ["linux", "windows", "macos"], toolchain: ["node"], generator: "export-only" },
  { id: "android", name: "Android WebView (Gradle)", category: "mobile", license: "Apache-2.0", mitCompatible: true, licenseNote: "Android Gradle Plugin and the platform WebView are Apache-2.0 (AOSP); the generated project vendors no third-party code.", source: "https://developer.android.com/build", licenseCheckedAt: "2026-11-30", version: "Android Gradle Plugin 8.7.3, platform 35", targets: ["android"], toolchain: ["java", "gradle"], generator: "export-only" },
  { id: "ios", name: "iOS WKWebView (Xcode project)", category: "mobile", license: "n/a (Apple SDK, no third-party code)", mitCompatible: true, licenseNote: "Generated sources are the user's; building needs Xcode under Apple's SDK terms.", source: "https://developer.apple.com/documentation/webkit/wkwebview", licenseCheckedAt: "2026-11-30", version: "Apple SDK runtime (no package)", targets: ["ios"], toolchain: ["xcodebuild"], generator: "export-only" },
  { id: "capacitor", name: "Capacitor", category: "mobile", license: "MIT", mitCompatible: true, source: "https://github.com/ionic-team/capacitor", licenseCheckedAt: "2026-11-30", targets: ["android", "ios", "web"], toolchain: ["node"], generator: "planned" },
  { id: "react-native", name: "React Native", category: "mobile", license: "MIT", mitCompatible: true, source: "https://github.com/facebook/react-native", licenseCheckedAt: "2026-11-30", targets: ["android", "ios"], toolchain: ["node"], generator: "planned" },
  { id: "node", name: "Node.js (built-in http)", category: "backend", license: "MIT", mitCompatible: true, source: "https://github.com/nodejs/node", licenseCheckedAt: "2026-11-30", version: "host Node.js >= 22.18", targets: ["linux", "windows", "macos"], toolchain: ["node"], generator: "implemented" },
  { id: "hono", name: "Hono", category: "backend", license: "MIT", mitCompatible: true, source: "https://github.com/honojs/hono", licenseCheckedAt: "2026-11-30", targets: ["linux", "windows", "macos"], toolchain: ["node"], generator: "planned" },
  { id: "fastify", name: "Fastify", category: "backend", license: "MIT", mitCompatible: true, source: "https://github.com/fastify/fastify", licenseCheckedAt: "2026-11-30", targets: ["linux", "windows", "macos"], toolchain: ["node"], generator: "planned" },
  { id: "fastapi", name: "FastAPI", category: "backend", license: "MIT", mitCompatible: true, source: "https://github.com/fastapi/fastapi", licenseCheckedAt: "2026-11-30", targets: ["linux", "windows", "macos"], toolchain: ["python3"], generator: "planned" },
  { id: "axum", name: "Axum", category: "backend", license: "MIT", mitCompatible: true, source: "https://github.com/tokio-rs/axum", licenseCheckedAt: "2026-11-30", targets: ["linux", "windows", "macos"], toolchain: ["cargo"], generator: "planned" },
  { id: "sqlite", name: "SQLite (node:sqlite)", category: "database", license: "Public Domain", mitCompatible: true, licenseNote: "Public domain; no attribution required.", source: "https://sqlite.org/copyright.html", licenseCheckedAt: "2026-11-30", version: "host Node.js node:sqlite runtime", targets: ["linux", "windows", "macos", "android", "ios"], toolchain: ["node"], generator: "implemented" },
  { id: "postgresql", name: "PostgreSQL via DevMoter BASE", category: "database", license: "PostgreSQL License", mitCompatible: false, licenseNote: "Permissive (MIT/BSD-like); keep the copyright notice when redistributing. Requires BASE per-app credentials, not implemented yet.", source: "https://www.postgresql.org/about/licence/", licenseCheckedAt: "2026-11-30", targets: ["linux"], toolchain: [], generator: "planned" },
  { id: "duckdb", name: "DuckDB via DevMoter BASE", category: "database", license: "MIT", mitCompatible: true, source: "https://github.com/duckdb/duckdb", licenseCheckedAt: "2026-11-30", targets: ["linux"], toolchain: [], generator: "planned" },
  { id: "valkey", name: "Valkey via DevMoter BASE", category: "database", license: "BSD-3-Clause", mitCompatible: false, licenseNote: "Permissive; keep the BSD notice when redistributing. Requires BASE per-app credentials, not implemented yet.", source: "https://github.com/valkey-io/valkey", licenseCheckedAt: "2026-11-30", targets: ["linux"], toolchain: [], generator: "planned" }
] satisfies FrameworkEntry[]);

export function findFramework(id: string): FrameworkEntry | undefined {
  return FRAMEWORKS.find((entry) => entry.id === id);
}

/**
 * Candidates that were evaluated and deliberately not allowlisted, with the reason.
 * Pake (https://github.com/tw93/Pake) moved from MIT to GPL-3.0 with an output exception
 * (LICENSE-EXCEPTION, 2026-06-11); Wrapper generates the Tauri project itself, so no Pake
 * source is copied or required.
 */
export const REJECTED_CANDIDATES: readonly { name: string; license: string; reason: string }[] = Object.freeze([
  { name: "Pake", license: "GPL-3.0 + Pake Output Exception", reason: "No longer MIT: Pake itself and any modification of its source are GPL-3.0; only unmodified standard-build output is exempt. Wrapper emits a plain Tauri 2 project instead and does not vendor Pake." },
  { name: "Nativefier", license: "MIT", reason: "MIT, but the upstream repository is archived (last push 2023-09)." }
]);
