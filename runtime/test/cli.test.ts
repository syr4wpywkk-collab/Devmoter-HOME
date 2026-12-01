import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { runCli } from "../src/cli.ts";

function box() {
  const home = mkdtempSync(path.join(tmpdir(), "devmoter-runtime-test-"));
  const bin = path.join(home, "bin");
  const config = path.join(home, "config");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh\necho "$@" >> '${home}/systemctl.log'\nexit 0\n`);
  writeFileSync(path.join(bin, "ss"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(bin, "systemctl"), 0o755);
  chmodSync(path.join(bin, "ss"), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: config, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` };
  const output: string[] = [];
  const errors: string[] = [];
  return {
    home,
    env,
    io: { out: (text: string) => output.push(text), err: (text: string) => errors.push(text) },
    output,
    errors,
    log: () => existsOrEmpty(path.join(home, "systemctl.log"))
  };
}
function existsOrEmpty(file: string) {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

test("stop controls only selected managed units in reverse dependency order", async () => {
  const b = box();
  const code = await runCli(["stop", "agent", "fast"], b.env, b.io);
  assert.equal(code, 0, b.errors.join("\n"));
  assert.deepEqual(b.log().trim().split("\n"), [
    "--user stop devmoter-home-agent.service",
    "--user stop devmoter-home-hermes.service",
    "--user stop devmoter-home-fast.service"
  ]);
});

test("start refuses a foreign listener without invoking systemctl", async () => {
  const b = box();
  writeFileSync(path.join(b.home, "bin", "ss"), "#!/bin/sh\necho 'LISTEN 0 10 127.0.0.1:8788 0.0.0.0:* users:((\"other\",pid=999999,fd=3))'\n");
  chmodSync(path.join(b.home, "bin", "ss"), 0o755);
  const code = await runCli(["start", "home"], b.env, b.io);
  assert.equal(code, 1);
  assert.match(b.errors.join("\n"), /refusing to stop or replace unmanaged processes/);
  assert.equal(b.log(), "");
});

test("config print is JSON and contains no secret-like unknown settings", async () => {
  const b = box();
  mkdirSync(path.join(b.env.XDG_CONFIG_HOME as string, "devmoter-home"), { recursive: true });
  writeFileSync(path.join(b.env.XDG_CONFIG_HOME as string, "devmoter-home", "env"), "DEVMOTER_HOME_PORT=9100\nSECRET_VALUE=do-not-print\n");
  const code = await runCli(["config", "print"], b.env, b.io);
  assert.equal(code, 0);
  const printed = JSON.parse(b.output.join("\n"));
  assert.equal(printed.home.port, 9100);
  assert.equal(printed.boot.autostart, true);
  assert.equal(JSON.stringify(printed).includes("do-not-print"), false);
});

test("an invalid port configuration blocks start but not an explicit HOME stop", async () => {
  const b = box();
  b.env.DEVMOTER_FAST_PORT = "8788";
  assert.equal(await runCli(["start", "home"], b.env, b.io), 1);
  assert.equal(b.log(), "");
  assert.equal(await runCli(["stop", "home"], b.env, b.io), 0);
  assert.equal(b.log().trim(), "--user stop devmoter-home.service");
});

test("doctor verifies boot-time unit enablement and user lingering", async () => {
  const b = box();
  b.env.USER = "devmoter";
  writeFileSync(path.join(b.home, "bin", "systemctl"), `#!/bin/sh
if [ "$1" = "--user" ]; then shift; fi
if [ "$1" = "show" ]; then
  unit="$2"
  printf '%s\n' "Id=$unit" "LoadState=loaded" "ActiveState=inactive" "SubState=dead" "UnitFileState=enabled" "Result=success" "ExecMainPID=0" "ExecMainStatus=0" "NRestarts=0"
  exit 0
fi
exit 0
`);
  writeFileSync(path.join(b.home, "bin", "loginctl"), "#!/bin/sh\nprintf 'yes\\n'\n");
  chmodSync(path.join(b.home, "bin", "systemctl"), 0o755);
  chmodSync(path.join(b.home, "bin", "loginctl"), 0o755);
  const code = await runCli(["doctor"], b.env, b.io);
  assert.equal(code, 0, b.errors.join("\n"));
  assert.match(b.output.join("\n"), /user lingering is enabled/);
  assert.match(b.output.join("\n"), /all enabled services are enabled/);
});

test("doctor fails closed when boot-time lingering is disabled", async () => {
  const b = box();
  b.env.USER = "devmoter";
  writeFileSync(path.join(b.home, "bin", "systemctl"), `#!/bin/sh
if [ "$1" = "--user" ]; then shift; fi
if [ "$1" = "show" ]; then
  unit="$2"
  printf '%s\n' "Id=$unit" "LoadState=loaded" "ActiveState=inactive" "SubState=dead" "UnitFileState=enabled" "Result=success" "ExecMainPID=0" "ExecMainStatus=0" "NRestarts=0"
  exit 0
fi
exit 0
`);
  writeFileSync(path.join(b.home, "bin", "loginctl"), "#!/bin/sh\nprintf 'no\\n'\n");
  chmodSync(path.join(b.home, "bin", "systemctl"), 0o755);
  chmodSync(path.join(b.home, "bin", "loginctl"), 0o755);
  const code = await runCli(["doctor"], b.env, b.io);
  assert.equal(code, 1);
  assert.match(b.errors.join("\n"), /user lingering is disabled/);
});

test("doctor treats the boot autostart opt-out as a warning and does not require lingering", async () => {
  const b = box();
  b.env.USER = "devmoter";
  mkdirSync(path.join(b.env.XDG_CONFIG_HOME as string, "devmoter-home"), { recursive: true });
  writeFileSync(path.join(b.env.XDG_CONFIG_HOME as string, "devmoter-home", "env"), "DEVMOTER_BOOT_AUTOSTART=off\n");
  writeFileSync(path.join(b.home, "bin", "systemctl"), `#!/bin/sh
if [ "$1" = "--user" ]; then shift; fi
if [ "$1" = "show" ]; then
  unit="$2"
  printf '%s\n' "Id=$unit" "LoadState=loaded" "ActiveState=inactive" "SubState=dead" "UnitFileState=enabled" "Result=success" "ExecMainPID=0" "ExecMainStatus=0" "NRestarts=0"
  exit 0
fi
exit 0
`);
  writeFileSync(path.join(b.home, "bin", "loginctl"), "#!/bin/sh\nprintf 'no\\n'\n");
  chmodSync(path.join(b.home, "bin", "systemctl"), 0o755);
  chmodSync(path.join(b.home, "bin", "loginctl"), 0o755);
  const code = await runCli(["doctor"], b.env, b.io);
  assert.equal(code, 0, b.errors.join("\n"));
  assert.match(b.output.join("\n"), /existing lingering and unit enablement are not validated/);
});
