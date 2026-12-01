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
  assert.match(help.stdout, /DevMoter HOME・Security Agent・FAST・BASE・Agent・Wrapper を再起動/);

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
  assert.match(printed.stdout, /^Environment=DEVMOTER_HOME_SECURITY_URL=http:\/\/127\.0\.0\.1:8795$/m);
  assert.doesNotMatch(printed.stdout, /DevMoter Security Agent/);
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

test("install-systemd-user adds the Security Agent unit once its binary is installed", () => {
  const box = sandbox();
  const binDir = path.join(box.home, ".local/share/devmoter-home/bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(path.join(binDir, "devmoter-security"), "#!/bin/sh\n");
  chmodSync(path.join(binDir, "devmoter-security"), 0o755);
  const unitDir = path.join(box.home, ".config/systemd/user");

  const installed = box.run("install-systemd-user.sh");
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /devmoter-security\.service: installed/);
  assert.match(installed.stdout, /devmoter-home\.service: installed/);
  const unit = readFileSync(path.join(unitDir, "devmoter-security.service"), "utf8");
  assert.match(unit, /^# Managed by DevMoter HOME/);
  assert.ok(unit.includes(`ExecStart=${binDir}/devmoter-security serve --host 127.0.0.1 --port 8795\n`));
  assert.ok(unit.includes(`EnvironmentFile=-${path.join(box.home, ".config/devmoter-home/env")}\n`));
  assert.match(readFileSync(path.join(unitDir, "devmoter-home.service"), "utf8"), /^Wants=network-online\.target devmoter-security\.service$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home.service"), "utf8"), /^Environment=DEVMOTER_HOME_SERVICE_TOKEN_FILE=.*\/service-tokens\/home\.token$/m);
  const envFile = readFileSync(path.join(box.home, ".config/devmoter-home/env"), "utf8");
  assert.match(envFile, /^# DEVMOTER_PASSKEY_ORIGINS=https:\/\/mari-pc\.tail1234\.ts\.net,http:\/\/localhost:8788$/m);
  assert.equal(box.run("install-systemd-user.sh", "--check").status, 0);

  box.setEnv({ DEVMOTER_SECURITY_PORT: "8788" });
  const clash = box.run("install-systemd-user.sh");
  assert.notEqual(clash.status, 0);
  assert.match(clash.stderr, /must differ/);
  box.setEnv({});

  writeFileSync(path.join(unitDir, "devmoter-security.service"), "[Service]\nExecStart=/bin/true\n");
  const refused = box.run("install-systemd-user.sh");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /devmoter-security\.service was not written by DevMoter HOME/);
});

test("install-systemd-user adds the FAST, BASE, Agent and Wrapper units listed in DEVMOTER_HOME_MODULES", () => {
  const box = sandbox();
  const unitDir = path.join(box.home, ".config/systemd/user");
  box.setEnv({ DEVMOTER_HOME_MODULES: "fast,base agent wrapper" });
  const installed = box.run("install-systemd-user.sh");
  assert.equal(installed.status, 0, installed.stderr);
  for (const unit of ["fast", "base", "hermes", "agent", "wrapper"]) {
    assert.match(installed.stdout, new RegExp(`devmoter-home-${unit}\\.service: installed`));
  }
  const home = readFileSync(path.join(unitDir, "devmoter-home.service"), "utf8");
  assert.match(home, /^Environment=DEVMOTER_HOME_FAST_URL=http:\/\/127\.0\.0\.1:8787$/m);
  assert.match(home, /^Environment=DEVMOTER_HOME_BASE_URL=http:\/\/127\.0\.0\.1:8796$/m);
  assert.match(home, /^Environment=DEVMOTER_HOME_AGENT_URL=http:\/\/127\.0\.0\.1:8650$/m);
  assert.match(home, /^Environment=DEVMOTER_HOME_WRAPPER_URL=http:\/\/127\.0\.0\.1:8791$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-fast.service"), "utf8"), /^Environment=POCKET_PORT=8787$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-base.service"), "utf8"), /^Environment=DEVMOTER_BASE_CONFIG=.*\/devmoter-home\/base\.config\.json$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-hermes.service"), "utf8"), /^Environment=API_SERVER_HOST=127\.0\.0\.1$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-agent.service"), "utf8"), /^Environment=HERMES_API_URL=http:\/\/127\.0\.0\.1:8642$/m);
  assert.match(home, /^After=.*devmoter-home-base\.service devmoter-home-fast\.service devmoter-home-hermes\.service devmoter-home-agent\.service devmoter-home-wrapper\.service$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-fast.service"), "utf8"), /^After=network-online\.target devmoter-home-base\.service$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-fast.service"), "utf8"), /^Environment=OPENCODE_PORT=49374$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-fast.service"), "utf8"), /^Environment=DEVMOTER_SECURITY_AGENT_URL=http:\/\/127\.0\.0\.1:8795$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-fast.service"), "utf8"), /^Environment=DEVMOTER_SECURITY_AGENT_TOKEN_FILE=.*\/service-tokens\/fast\.token$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-base.service"), "utf8"), /^Environment=DEVMOTER_SECURITY_AGENT_TOKEN_FILE=.*\/service-tokens\/base\.token$/m);
  assert.doesNotMatch(readFileSync(path.join(unitDir, "devmoter-home-base.service"), "utf8"), /\/api-token$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-agent.service"), "utf8"), /^Environment=DEVMOTER_SECURITY_AGENT_TOKEN_FILE=.*\/service-tokens\/devagent\.token$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-agent.service"), "utf8"), /^After=network-online\.target devmoter-home-hermes\.service$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-wrapper.service"), "utf8"), /^Environment=DEVMOTER_WRAPPER_PORT=8791$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-wrapper.service"), "utf8"), /^Environment=DEVMOTER_WRAPPER_UI_DIST=.*\/apps\/wrapper\/dist$/m);

  box.setEnv({ DEVMOTER_HOME_MODULES: "office" });
  const unknown = box.run("install-systemd-user.sh");
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown module office/);
  box.setEnv({ DEVMOTER_HOME_MODULES: "fast", DEVMOTER_BASE_PORT: "8787" });
  assert.match(box.run("install-systemd-user.sh").stderr, /must differ/);
  box.setEnv({});
  assert.equal(box.run("install-systemd-user.sh").status, 0);
  assert.doesNotMatch(readFileSync(path.join(unitDir, "devmoter-home.service"), "utf8"), /FAST_URL/);
});

test("runtime env file controls install-time ports and module selection without executing shell syntax", () => {
  const box = sandbox();
  const configDir = path.join(box.home, ".config/devmoter-home");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, "env"), [
    "DEVMOTER_HOME_PORT=9100",
    "DEVMOTER_FAST_PORT=9101",
    "DEVMOTER_BASE_PORT=9102",
    "DEVMOTER_AGENT_PORT=9103",
    "DEVMOTER_HERMES_PORT=9104",
    "DEVMOTER_SECURITY_PORT=9105",
    "DEVMOTER_WRAPPER_PORT=9107",
    "OPENCODE_PORT=9106",
    "DEVMOTER_HOME_MODULES=fast,base",
    "DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=owner.name",
    "MARKER=$(echo should-not-run)",
    ""
  ].join("\n"));
  box.setEnv({ DEVMOTER_HOME_PORT: "9200", DEVMOTER_HOME_MODULES: "agent" });
  const installed = box.run("install-systemd-user.sh");
  assert.equal(installed.status, 0, installed.stderr);
  const unitDir = path.join(box.home, ".config/systemd/user");
  assert.match(readFileSync(path.join(unitDir, "devmoter-home.service"), "utf8"), /^Environment=DEVMOTER_HOME_PORT=9100$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-fast.service"), "utf8"), /^Environment=POCKET_PORT=9101$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-fast.service"), "utf8"), /^Environment=OPENCODE_PORT=9106$/m);
  assert.match(readFileSync(path.join(unitDir, "devmoter-home-fast.service"), "utf8"), /^Environment=DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=owner\.name$/m);
  assert.equal(existsSync(path.join(unitDir, "devmoter-home-agent.service")), false);
  assert.equal(existsSync(path.join(box.home, "should-not-run")), false);
});

test("install-systemd-user refuses unsafe or misspelled auth startup profiles", () => {
  const box = sandbox();
  const configDir = path.join(box.home, ".config/devmoter-home");
  mkdirSync(configDir, { recursive: true });
  const envFile = path.join(configDir, "env");
  const unitFile = path.join(box.home, ".config/systemd/user/devmoter-home.service");

  writeFileSync(envFile, "DEVMOTER_HOME_AUTH=off\nDEVMOTER_SECURITY_AGENT=on\nDEVMOTER_HOME_ALLOWED_HOSTS=mari-pc.tail1234.ts.net\n");
  const exposed = box.run("install-systemd-user.sh");
  assert.notEqual(exposed.status, 0);
  assert.match(exposed.stderr, /requires DEVMOTER_HOME_AUTH=required/);
  assert.equal(existsSync(unitFile), false);

  writeFileSync(envFile, "DEVMOTER_HOME_AUTH=require\nDEVMOTER_SECURITY_AGENT=on\n");
  const typo = box.run("install-systemd-user.sh");
  assert.notEqual(typo.status, 0);
  assert.match(typo.stderr, /must be off or required/);
  assert.equal(existsSync(unitFile), false);

  writeFileSync(envFile, "DEVMOTER_HOME_AUTH=required\nDEVMOTER_SECURITY_AGENT=off\n");
  const noAgent = box.run("install-systemd-user.sh");
  assert.notEqual(noAgent.status, 0);
  assert.match(noAgent.stderr, /requires the Security Agent/);
  assert.equal(existsSync(unitFile), false);

  writeFileSync(envFile, "DEVMOTER_HOME_AUTH=required\nDEVMOTER_SECURITY_AGENT=on\nDEVMOTER_HOME_ALLOWED_HOSTS=mari-pc.tail1234.ts.net\n");
  const required = box.run("install-systemd-user.sh");
  assert.equal(required.status, 0, required.stderr);
  assert.equal(existsSync(unitFile), true);
});

test("build-security-agent reports a missing build and refuses to install Rust when told not to", () => {
  const box = sandbox();
  const check = box.run("build-security-agent.sh", "--check");
  assert.equal(check.status, 1);
  assert.match(check.stdout, /needs build/);
  box.setEnv({ DEVMOTER_INSTALL_RUST: "0" });
  const refused = box.run("build-security-agent.sh");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /cargo が見つかりません/);
  assert.equal(existsSync(path.join(box.home, ".rustup")), false);
});

test("devmoter security parses the env file without executing shell syntax", () => {
  const box = sandbox();
  const binDir = path.join(box.home, ".local/share/devmoter-home/bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(path.join(binDir, "devmoter-security"), "#!/bin/sh\nprintf '%s\\n' \"$DEVMOTER_PASSKEY_RP_ID\"\n");
  chmodSync(path.join(binDir, "devmoter-security"), 0o755);
  const configDir = path.join(box.home, ".config/devmoter-home");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, "env"), `DEVMOTER_PASSKEY_RP_ID=example host\nPWN=$(echo x > '${box.home}/pwned')\n`);
  const result = box.run("devmoter-up.sh", "security", "identity", "users");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "example host");
  assert.equal(existsSync(path.join(box.home, "pwned")), false);
});

test("devmoter security needs the built Security Agent", () => {
  const box = sandbox();
  const result = box.run("devmoter-up.sh", "security", "identity", "users");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Security Agent をビルドしてください/);
});

test("DEVMOTER_SECURITY_AGENT=off keeps module defense gates unconfigured and omits the security unit", () => {
  const box = sandbox();
  const binDir = path.join(box.home, ".local/share/devmoter-home/bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(path.join(binDir, "devmoter-security"), "#!/bin/sh\n");
  chmodSync(path.join(binDir, "devmoter-security"), 0o755);
  box.setEnv({ DEVMOTER_SECURITY_AGENT: "off", DEVMOTER_HOME_MODULES: "fast,base,agent" });
  const result = box.run("install-systemd-user.sh", "--print");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /devmoter-security\.service/);
  assert.doesNotMatch(result.stdout, /DEVMOTER_SECURITY_AGENT_URL/);
  assert.doesNotMatch(result.stdout, /DEVMOTER_SECURITY_AGENT_TOKEN_FILE/);
  assert.doesNotMatch(result.stdout, /DEVMOTER_HOME_SERVICE_TOKEN_FILE/);
});

test("documented none selection renders HOME without optional module URLs", () => {
  const box = sandbox();
  const configDir = path.join(box.home, ".config/devmoter-home");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, "env"), "DEVMOTER_HOME_MODULES=none\n");
  box.setEnv({ DEVMOTER_HOME_MODULES: "" });
  const result = box.run("install-systemd-user.sh", "--print");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /DEVMOTER_HOME_(FAST|BASE|AGENT|WRAPPER)_URL/);
});
