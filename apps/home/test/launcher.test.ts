import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const script = (name: string) => path.join(repo, "scripts", name);

function sandbox() {
  const home = mkdtempSync(path.join(tmpdir(), "devmoter-home-launcher-"));
  const bin = path.join(home, "fake-bin");
  mkdirSync(bin);
  // systemctl is recorded instead of run; tailscale reports a tailnet name.
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh\necho "$@" >> "${home}/systemctl.log"\n`);
  writeFileSync(path.join(bin, "tailscale"), `#!/bin/sh\necho '{"Self":{"DNSName":"mari-pc.tail1234.ts.net."}}'\n`);
  chmodSync(path.join(bin, "systemctl"), 0o755);
  chmodSync(path.join(bin, "tailscale"), 0o755);
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    PATH: `${bin}:${path.join(home, ".local/bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin`
  };
  const run = (name: string, ...args: string[]) =>
    spawnSync("bash", [script(name), ...args], { env: { ...env, ...extraEnv }, encoding: "utf8" });
  let extraEnv: Record<string, string> = {};
  return { home, env, run, setEnv: (extra: Record<string, string>) => (extraEnv = extra) };
}

test("install-command writes a devmoter wrapper and replaces only DevMoter-managed ones", () => {
  const box = sandbox();
  const target = path.join(box.home, ".local/bin/devmoter");
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "#!/usr/bin/env bash\n# Managed by DevMoter FAST (scripts/install-command.sh)\nexec bash /old/fast/scripts/devmoter-up.sh\n");

  const first = box.run("install-command.sh", "--user");
  assert.equal(first.status, 0, first.stderr);
  const wrapper = readFileSync(target, "utf8");
  assert.match(wrapper, /# Managed by DevMoter HOME/);
  assert.ok(wrapper.includes(`exec bash "$REPO/scripts/devmoter-up.sh" "$@"`));
  assert.ok(wrapper.includes(`REPO="${repo}"`));
  assert.equal(statSync(target).mode & 0o777, 0o755);
  assert.match(box.run("install-command.sh", "--user").stdout, /unchanged/);

  const help = spawnSync(target, ["--help"], { env: box.env, encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /DevMoter HOME を再起動/);

  writeFileSync(target, "#!/bin/sh\necho mine\n");
  const refused = box.run("install-command.sh", "--user");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /not installed by DevMoter/);
  assert.equal(readFileSync(target, "utf8"), "#!/bin/sh\necho mine\n");
});

test("install-systemd-user renders the HOME unit on 8788 and refuses custom units", () => {
  const box = sandbox();
  const unitFile = path.join(box.home, ".config/systemd/user/devmoter-home.service");
  const envFile = path.join(box.home, ".config/devmoter-home/env");

  const printed = box.run("install-systemd-user.sh", "--print");
  assert.equal(printed.status, 0, printed.stderr);
  assert.doesNotMatch(printed.stdout, /@[A-Z]+@/);
  assert.match(printed.stdout, /^Environment=DEVMOTER_HOME_PORT=8788$/m);
  assert.match(printed.stdout, /^Environment=DEVMOTER_HOME_HOST=127\.0\.0\.1$/m);
  assert.doesNotMatch(printed.stdout, /^Conflicts=/m);
  assert.ok(printed.stdout.includes(`ExecStart=${process.execPath} ${repo}/apps/home/server/main.ts`));
  assert.ok(printed.stdout.includes(`WorkingDirectory=${repo}\n`));
  assert.ok(printed.stdout.includes(`EnvironmentFile=-${envFile}\n`));
  assert.equal(existsSync(unitFile), false);

  assert.equal(box.run("install-systemd-user.sh", "--check").status, 1);
  const installed = box.run("install-systemd-user.sh");
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(readFileSync(unitFile, "utf8"), printed.stdout);
  assert.match(readFileSync(path.join(box.home, "systemctl.log"), "utf8"), /--user daemon-reload/);
  assert.match(readFileSync(envFile, "utf8"), /^# DEVMOTER_HOME_ALLOWED_HOSTS=mari-pc\.tail1234\.ts\.net$/m);
  assert.doesNotMatch(readFileSync(envFile, "utf8"), /^DEVMOTER_HOME_ALLOWED_HOSTS=/m);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  assert.match(box.run("install-systemd-user.sh").stdout, /unchanged/);
  assert.equal(box.run("install-systemd-user.sh", "--check").status, 0);

  box.setEnv({ DEVMOTER_HOME_PORT: "9100" });
  assert.match(box.run("install-systemd-user.sh").stdout, /updated/);
  assert.match(readFileSync(unitFile, "utf8"), /^Environment=DEVMOTER_HOME_PORT=9100$/m);
  box.setEnv({ DEVMOTER_HOME_PORT: "99999" });
  assert.notEqual(box.run("install-systemd-user.sh").status, 0);
  box.setEnv({});

  writeFileSync(unitFile, "[Service]\nExecStart=/bin/true\n");
  const refused = box.run("install-systemd-user.sh");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /not written by DevMoter HOME/);
  assert.equal(readFileSync(unitFile, "utf8"), "[Service]\nExecStart=/bin/true\n");
});

test("devmoter refuses unknown arguments", () => {
  const box = sandbox();
  const result = box.run("devmoter-up.sh", "--bogus");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage: devmoter/);
});
