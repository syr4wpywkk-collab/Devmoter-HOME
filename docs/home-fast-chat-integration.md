# HOME → FAST native chat: staged implementation

Refs #275. The first integrated workspace is read-only (#277). This change defines the request contract for existing Codex threads. It does not expose an HTTP endpoint or execute an operation.

## Transport and authorization requirements

- One HOME origin; browser calls HOME only, with its existing device-bound HttpOnly session.
- Verify the live HOME session on each request, and require the explicitly configured FAST owner account. Reject missing owner mapping, revoked or suspicious sessions, unavailable Security Agent and denied resource permissions. Honor FAST passkey/MFA requirements; do not infer passkey assurance from a generic MFA bit.
- FAST currently accepts a service credential for integration reports only. Do not reuse that read credential for chat execution. Security Agent service sign-in namespaces intentionally cannot access HOME sessions. Do not forward the HOME session cookie, owner API token or recovery key to FAST or weaken the namespace check.
- Introduce a narrowly scoped, auditable delegation mechanism bound to the verified human session, specific FAST resource, exact action, request ID and short expiry; FAST must verify the delegation and resource authorization before running anything. No implicit owner access.
- Use the existing FAST Codex enforcement path (registered project, host-controlled sandbox and approval, execution checks, deduplication and countermeasure checks). Do not call the raw Codex bridge directly from HOME. Scope events and approvals to the authorized session; do not auto-approve.
- Strict same-origin mutation checks, bounded JSON and output, no arbitrary proxy, user-selected URL, method, project path, credentials or execution authority. Audit decisions without chat contents or tokens.
- A send request ID is a correlation/idempotency input, not a credential. The live implementation must scope deduplication to the authorized principal and thread and handle retries without duplicate sends.
- On authentication loss, disconnect or restart, stop serving protected data; never resume a pending send automatically.

## Delivery order

1. This PR: strict shared request validation and exact mapping for `thread/read` and `turn/start`. No public endpoint.
2. Security Agent delegation and authorization, with owner mapping, assurance, replay, expiry, revocation and resource-level denial tests.
3. FAST adapter using existing enforcement; then authenticated HOME read and send routes. Test successful use and fail-closed behavior before enabling.
4. Native chat UI, bounded conversation history, streaming, cancellation and approval UI; tests on localhost and Tailscale, then QR/IPA.

No additional module listener is exposed. Existing FAST routes, sessions and authentication remain unchanged until a reviewed live adapter is available.
