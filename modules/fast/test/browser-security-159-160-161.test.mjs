import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBrowserProcessLifecycle,
  processDescendants
} from "../server/browser-process-lifecycle.mjs";
import {
  findListenerProcess,
  readListenerDetails,
  verifyListenerIdentity
} from "../server/listener-identity.mjs";
import { createPreviewRelayOwnershipGuard } from "../server/browser-preview-relay.mjs";

test("#159 processDescendants and lifecycle retain profile when process survives SIGKILL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bpl-159-"));
  try {
    const profileDir = join(dir, "remote-999999-test");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, "lock"), "alive");

    const table = [
      { pid: 100, ppid: 1, startTime: "10", cmdline: "chrome" },
      { pid: 101, ppid: 100, startTime: "11", cmdline: "chrome-renderer" }
    ];
    const tree = processDescendants(100, table);
    assert.deepEqual(tree, [{ pid: 101, startTime: "11" }]);

    const retainedProfiles = new Map([
      [profileDir, { child: { kill: () => {} }, exited: true, tree }]
    ]);
    const lifecycle = createBrowserProcessLifecycle({
      profilesDir: dir,
      listProcesses: () => table,
      killProcess: () => {},
      isProcessAlive: () => false,
      retainedProfiles
    });

    await lifecycle.retryRetainedProfiles();
    assert.equal(retainedProfiles.has(profileDir), true, "profile must be retained while descendant is alive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#160 listener-identity resolves PID and cmdline from /proc/net/tcp and /proc/<pid>/cmdline", () => {
  const tcp = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 54321 1 00000000 100 0 0 10 0"
  ].join("\n");

  const mockProc = {
    readFile: path => {
      if (path === "/proc/net/tcp") return tcp;
      if (path === "/proc/4242/cmdline") return "node\x00server.mjs\x00--port\x008080\x00";
      throw new Error("ENOENT");
    },
    readdir: path => {
      if (path === "/proc") return ["1", "4242"];
      if (path === "/proc/4242/fd") return ["0", "3"];
      return [];
    },
    readlink: path => (path === "/proc/4242/fd/3" ? "socket:[54321]" : "/dev/null")
  };

  const proc = findListenerProcess("54321", mockProc);
  assert.deepEqual(proc, { pid: 4242, cmdline: "node server.mjs --port 8080" });

  const details = readListenerDetails("127.0.0.1", 8080, mockProc);
  assert.equal(details.identity, "socket:54321");
  assert.equal(details.pid, 4242);
  assert.equal(details.cmdline, "node server.mjs --port 8080");

  assert.equal(verifyListenerIdentity("127.0.0.1", 8080, details, mockProc), true);
  assert.equal(
    verifyListenerIdentity("127.0.0.1", 8080, { ...details, cmdline: "python3 -m http.server" }, mockProc),
    false
  );
});

test("#161 preview relay ownership guard rejects revoked device, inactive session, or changed listener", () => {
  let active = true;
  let revoked = false;
  let currentListener = "socket:111";

  const allow = createPreviewRelayOwnershipGuard({
    owner: { get session() { return { active, ownerDeviceId: "dev-1" }; } },
    preview: { host: "127.0.0.1", port: 3000 },
    expectedListener: "socket:111",
    readPreviewListener: () => currentListener,
    isDeviceRevoked: id => revoked && id === "dev-1"
  });

  assert.equal(allow(), true);

  revoked = true;
  assert.equal(allow(), false, "revoked owner device must be rejected");
  revoked = false;

  currentListener = "socket:222";
  assert.equal(allow(), false, "changed listener must be rejected");
  currentListener = "socket:111";

  active = false;
  assert.equal(allow(), false, "inactive session must be rejected");
});
