# FAST operation screen mount — staged migration (#275)

This change prepares the existing FAST UI for the fixed same-origin namespace `/apps/fast/`. It does not register that route, publish a mounted bundle, or expose a new API. Standalone remains the supported runtime until the gateway and complete client migration are verified.

Migrated paths: health, selected Codex/OpenCode/Devin requests and event streams, API Chat JSON, Office JSON/download/PDF worker, remote browser JSON/socket, session expiry link. Remaining root-relative API call sites, build/static public assets, login/pair scripts, auth redirects and cookie/device scoping, terminal socket, worker registration migration and other surface URLs must be checked before enabling the mount. Do not use a blanket fetch monkey patch or rewrite host/origin to bypass policy. Preserve FAST's own authorization, passkeys, device checks, sandbox, remote browser restrictions and isolated untrusted content. Do not forward raw OpenCode or arbitrary URLs.

Standalone service worker now removes only its own old build caches, reads only its own cache, excludes sibling app paths and does not select sibling windows for push navigation. Mounted FAST does not register the root worker. Existing root-scoped registrations from a previous deployment on the HOME origin still require an explicit migration plan; no new worker is enabled for the mounted UI.

Acceptance before activation: separate mounted bundle, exact path/operation contracts, auth and session boundary tests, SSE/WS reconnect and revocation, document download/attachment, standalone regressions, iPhone Safari actual operations. No picker/dashboard redesign or IPA/APK work.
