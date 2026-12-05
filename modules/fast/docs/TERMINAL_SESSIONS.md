# Persistent terminal sessions — foundation

This MAR-15 slice adds named sessions backed by `tmux` where it is installed. A persistent session is opt-in at creation; ordinary PTYs keep their existing lifecycle.

## Lifecycle

- The Host creates a random, server-owned tmux session name in a dedicated `devmoter-fast` tmux socket namespace, starts it without loading the user's personal tmux configuration, and runs the selected login shell in the registered project directory. User-visible names are metadata only and never become shell arguments.
- Closing the phone/browser WebSocket detaches the client. The tmux job continues while the DevMoter host service remains running.
- Session metadata is stored at the configured host state path with owner-only directory/file permissions and atomic replacement. It includes the project binding, cwd, expiry, and a SHA-256 hash of the session capability; it never stores the bearer value.
- A trusted device can list only the sessions it owns and explicitly claim one of its own persistent sessions to rotate/re-issue its capability. Ownership is immutable: requests from another trusted device are rejected even when they target a valid session ID. Device revocation closes active sockets and terminates that device's managed terminal sessions.
- Persistent session capabilities are delivered only in an HttpOnly, SameSite=Strict cookie scoped to that session path. HTTPS requests receive Secure cookies. WebSocket attachment still uses a short-lived, single-use, same-Origin ticket.
- The default absolute TTL is 12 hours. Expired sessions are killed and stale metadata is removed. The existing maximum of four live sessions applies to both persistent and ordinary PTYs.
- Explicit termination kills the tmux session, expires its cookie, and removes its persisted metadata. DevMoter shutdown detaches the tmux client instead of terminating the named job.

## Platform and operational boundaries

- Persistent mode requires `tmux` and a functioning `node-pty`. If tmux is missing, the API returns an unavailable response and ordinary PTYs remain usable. The host capability list advertises named persistence only when tmux is detected at startup.
- The expected supported environments are Linux, macOS, and a Linux environment under WSL. A native Windows shell without tmux does not advertise persistent sessions.
- Browser disconnect persistence is supported. Surviving a DevMoter service restart depends on the service supervisor preserving the tmux server. The current systemd unit uses `KillMode=control-group`, which can terminate all processes in the service cgroup during a stop/restart; this slice does not change that unit or promise restart survival. A later service-supervisor integration must define a managed, cleanup-safe tmux scope before claiming that guarantee.
- This remains a single-user host feature. A DevMoter owner credential alone is insufficient: terminal APIs also require a valid trusted-device token. Trusted-device identity is the terminal ownership boundary, not separate human-user authorization; another trusted device cannot take over an existing terminal and must start its own session.
- The device token is currently kept in script-readable browser local storage, so same-origin XSS remains a token-theft risk. Session metadata is private but includes local project paths.
- Persistent sessions without an owner device ID are legacy host-only records and are not exposed as shared sessions to trusted devices.

## Verification boundary

Unit tests cover browser detach, server-manager reconstruction from private metadata when the tmux session remains available, owner-filtered listing, cross-device claim/access rejection, owner-device capability rotation, project revalidation, metadata permissions, stale/malformed state, session cap, revocation, and explicit termination. Tests using a fake tmux runner do not establish native Windows/macOS/WSL acceptance or systemd restart behavior.
