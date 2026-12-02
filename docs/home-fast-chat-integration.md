# HOME → FAST native Codex chat

Refs #275, #282, #283. This is a staged, opt-in Web integration. The existing FAST interface remains available on the host. IPA/APK are out of scope.

## Supported boundary

- Existing Codex threads: bounded plain-text history, explicit message send, execution-state tracking, exact-turn interrupt.
- Pending approval previews, exact-instance decline, and one-time acceptance for ordinary commands whose entire command, working directory and reason can be displayed without redaction or truncation. Unknown fields, file-change requests, permission amendments, high risk or paused loops require review in the existing FAST interface. No automatic or session-wide approval.
- Read, send, interrupt and each approval action require separate one-use operation tickets, issued by the Security Agent for a live device-bound HOME owner session with MFA/passkey assurance and current resource permissions. FAST validates the HOME service identity, its own service identity and the existing FAST passkey/sandbox/defense rules. No browser-side service credentials or arbitrary RPC proxy.
- Send claims are persisted to prevent duplicate dispatch of the same owner/thread/request ID. No automatic retry of an uncertain mutation. Acknowledgment is not completion.
- History refresh is bounded to a 30-second scheduling window at 3-second intervals; it is not token streaming. Stop watching is distinct from stopping execution.

## Configuration (after reviewed merge and verification)

All features default off. Do not enable any flag before the combined CI and a trusted local browser trial pass. Keep the existing HOME authentication configuration and loopback listeners; never expose module ports or Security Agent directly.

The shared non-secret runtime configuration at `~/.config/devmoter-home/env` supports these explicit opt-ins:

```dotenv
DEVMOTER_HOME_AUTH=required
DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=YOUR_EXISTING_OWNER
DEVMOTER_SECURITY_CHAT_OWNER=YOUR_EXISTING_OWNER
DEVMOTER_HOME_FAST_CHAT=1
DEVMOTER_HOME_FAST_SEND=0
DEVMOTER_HOME_FAST_INTERRUPT=0
DEVMOTER_HOME_FAST_DECLINE=0
DEVMOTER_HOME_FAST_ACCEPT=0
```

Preserve your existing module selection and make sure it includes FAST. Replace the placeholder with the actual existing owner name; never place a password, recovery key or API token here. The owner must already have the necessary permissions and a genuine MFA/passkey session. Existing FAST passkey step-up remains mandatory if configured; the delegated route refuses rather than bypasses it. Do not turn that requirement off to make the trial work.

Run `devmoter config validate` before restarting services. The renderer passes validated flags to HOME and FAST and the explicit owner to Security Agent. Start with read-only; test logout, revoked session, and absence of permissions before enabling mutations individually. Acceptance additionally requires decline/preview support. On any unexpected behavior, restore all five flags to 0 and reinstall/restart through the normal devmoter command. This does not remove existing application data.

## Verification

- Root typecheck, unit tests and build; FAST adapter unit tests; Rust x64/ARM64 tests.
- Combined CI invokes the real Security Agent HTTP handler with isolated test identities and credentials, actual HOME gateway and FAST adapters, and a mock Codex backend. No real command is executed and no production state is touched.
- Real browser/Tailscale, live Codex protocol compatibility, permissions and project access, existing FAST passkey interoperability and systemd deployment still require physical-host validation.
- Token streaming, new-thread lifecycle, full file-change approval, other backends and the remaining modules are not implemented by these two PRs. No full-integration completion claim until those boundaries are tested.
