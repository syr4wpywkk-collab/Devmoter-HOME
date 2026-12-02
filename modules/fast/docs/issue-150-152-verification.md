# FAST regression and security verification (#150–#152)

## #150: Safari/PWA recovery and cache policy

The service worker is network-first and returns an explicit 503/no-store on
failure when no eligible cached response exists. The authenticated shell,
application bundles, API, login, pairing and sibling applications are not
stored in Cache Storage. Only anonymous, exact-path public PWA metadata with
an explicit `Cache-Control: public` and no conflicting directive is eligible.
The current FAST server marks public metadata `no-store`, so this design does
not promise offline startup. The worker can install without fetching the app
shell; activation attempts to remove only old FAST cache names. Cache storage
errors do not prevent claiming clients. Old entries are never used by the new
worker, but if deletion fails they may remain in local browser storage.

Check the configured FAST origin and port first, independently of Tailscale.
For the original incident the FAST port was 8788; do not assume another port
belongs to FAST or reassign/stop another service. Substitute the configured
FAST port and configured HTTPS origin if the deployment differs.

```sh
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/sw.js
# Replace with the actual configured tailnet HTTPS origin; do not use a token.
curl -sS -o /dev/null -w '%{http_code}\n' 'https://YOUR-FAST-ORIGIN/sw.js'
tailscale serve status
```

A 200 on the public worker endpoint checks reachability, not authenticated app
startup. Confirm normal login and startup separately. Deploy a build with a new
build stamp. On iOS reopen Safari and reload the existing FAST site while online;
close/reopen the installed PWA and verify the new worker is active. Test online,
offline, reconnect, logout, and the next login; confirm no old authenticated shell
is returned when offline. If an old worker still controls the page, remove its
registration/FAST caches via Safari Web Inspector when available. As a last
resort remove website data for the configured origin in iOS Safari settings and
reopen the site. This may sign out other apps on the same origin and delete
local data; obtain user consent first. Do not disable auth or expose ports.

## #151: input and resource limits

MCP rejects oversized lines while consuming the byte stream, validates tool
arguments, ignores execution-bearing notifications, bounds concurrent work and
response bytes, and uses fixed/sanitized errors. WebSocket upgrades have a
bounded verifier pool and timeout; a cancelled verifier cannot complete an
upgrade later. Slots remain occupied until a verifier settles, intentionally
failing closed when the verifier is unhealthy. The viewer rejects malformed
message shapes and bounds pending operations. An action already executing in
the manager may still complete; cancellation within Chromium is not established
by these tests. No socket endpoint, origin rules, token capabilities, or network
permissions are expanded.

## #152: trust boundary and remaining P1

All page-derived DOM, title, URL, and screenshot results are labelled untrusted.
The MCP adapter never executes tool calls merely because page data contains
instructions, and page-supplied trust markers cannot override local metadata.
The server's existing token capabilities and workspace `deny`/`ask` policies
remain independent of page content. The regression tests exercise the MCP and
direct HTTP paths with synthetic data, read-only tokens and explicit ask policy.

This is not a complete prompt-injection defence. A model with a valid
`browser.act` grant and an allow policy can still choose a harmful but allowed
same-origin operation after viewing a hostile page. A string wrapper or MCP
`_meta` alone does not establish trusted intent, and isolation of Chromium does
not prevent same-origin form submissions or application-side effects.

For completion, require a trusted host/user authorization path for actions not
covered by a narrow, user-defined task grant. The grant must be server-side,
bound to run/token, project, preview identity, session, driver generation,
exact normalized operation and expiry; page content and the model cannot issue
or expand it. Revalidate authorization at execution time after any queue delay;
reject mismatches, revoked/expired grants and reused one-shot approvals. Use a
trusted local UI outside the remote page for explicit authorization; keep raw
credentials and approval material out of model context, logs and Git. Test
malicious DOM, titles and screenshots, stale approvals, direct HTTP bypass and
same-origin side effects using synthetic data. Do not treat this future design
as implemented or merge a related PR with this P1 unresolved.

## Verification commands

From the repository root, with the normal FAST dependencies already installed:

```sh
cd modules/fast
node --test test/service-worker-cache-lifecycle.test.mjs test/service-worker-build-cache.test.mjs
node --test test/browser-mcp-input-boundary.test.mjs test/browser-websocket-error-boundary.test.mjs test/browser-agent-page-trust-boundary.test.mjs
node --test test/browser-mcp.test.mjs test/browser-websocket.test.mjs test/browser-remote-hardening.test.mjs
npm run typecheck
npm run lint
npm run build
npm test
```

Run real Chromium on both x86_64 and ARM64 and iOS Safari/PWA smoke tests before
closing the relevant issues. A mock or source-level test is not a substitute.
