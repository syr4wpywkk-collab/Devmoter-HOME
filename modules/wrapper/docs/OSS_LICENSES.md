# OSS used or emitted by Wrapper

Wrapper prefers MIT-compatible components. The authoritative list is `packages/wrapper-contracts/src/frameworks.ts`
(each entry records license, source, version/resolution rule and the date the license was checked); generated apps also carry a `DEPENDENCIES.md`.
Wrapper itself is first-party HOME source rather than an imported upstream snapshot; `modules/wrapper/PROVENANCE.json` records that origin and its `UNLICENSED` private-package metadata.

## Runtime dependencies of Wrapper itself

| Component | License | Use |
| --- | --- | --- |
| Node.js (≥ 22.18) built-ins incl. `node:sqlite` | MIT | service, generated gateways, per-app SQLite |
| React / React DOM 19.3.1 | MIT | UI |
| Vite 8.3.8 (dev) | MIT | UI build |
| TypeScript 7.0.2 (dev) | Apache-2.0 | type checking |
| bubblewrap (system package) | LGPL-2.0-or-later | sandbox, invoked as a separate program, not linked |
| GNU tar (system, tests only) | GPL-3.0-or-later | verifying exported archives, invoked as a program |

No third-party code is vendored into this module.

## Emitted into generated projects (not installed by Wrapper)

| Component | License | Notes |
| --- | --- | --- |
| Tauri 2 / tauri-plugin-opener | MIT OR Apache-2.0 | used under MIT; the system WebView (WebKitGTK, WebView2, WKWebView) keeps its own license |
| Electron 45.5.0 | MIT | redistributed binaries must include Chromium's `LICENSES.chromium.html` |
| Android Gradle Plugin 8.7.3, Android SDK platform 35 | Apache-2.0 (SDK under the Android SDK License) | fetched by Gradle / sdkmanager at build time, not vendored |
| iOS UIKit / WebKit | Apple SDK terms | the Xcode project uses only system frameworks; building needs Xcode on macOS |
| GitHub Actions `actions/checkout`, `actions/upload-artifact` | MIT | referenced by the emitted (not executed) iOS workflow |

## Evaluated and rejected

| Candidate | License | Reason |
| --- | --- | --- |
| Pake | GPL-3.0 with Pake Output Exception | Pake and modified Pake source are GPL-3.0; Wrapper emits a plain Tauri project instead |
| Nativefier | MIT | upstream archived (2023-09), unmaintained |
