import { chmod } from "node:fs/promises";
import { connect as connectTcp, createServer as createNetServer } from "node:net";

/**
 * Verify that the session is still active, its owner device is not revoked,
 * and the preview port listener still matches the expected identity.
 */
export function createPreviewRelayOwnershipGuard({
  owner,
  preview,
  expectedListener,
  readPreviewListener,
  isDeviceRevoked = () => false
}) {
  return () => {
    const session = owner?.session;
    if (!session?.active) return false;
    if (session.ownerDeviceId && isDeviceRevoked(session.ownerDeviceId)) return false;
    if (typeof readPreviewListener === "function") {
      return readPreviewListener(preview.host, preview.port) === expectedListener;
    }
    return true;
  };
}

/**
 * Host end of the sandbox's network: each connection Chromium opens to the
 * preview address inside its empty network namespace arrives here, and is
 * forwarded only while `allow()` confirms session and listener ownership.
 */
export async function startPreviewRelay({ socketPath, host, port, allow }) {
  const targetHost = String(host).replace(/^\[|\]$/g, "");
  const server = createNetServer(client => {
    client.on("error", () => {});
    if (!allow()) {
      client.destroy();
      return;
    }
    const upstream = connectTcp({ host: targetHost, port });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600).catch(() => {});
  server.unref();
  return server;
}
