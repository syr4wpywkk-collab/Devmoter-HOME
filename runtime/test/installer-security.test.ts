import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const mode = (file: string) => statSync(file).mode & 0o777;

function tempHome(prefix: string) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

test("user command install is executable, owned by the target path atomically, and leaves no staged files", () => {
  const home = tempHome("devmoter-install-command-");
  const result = spawnSync("bash", [path.join(root, "scripts/install-command.sh"), "--user"], {
    env: { ...process.env, HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin" },
    encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  const target = path.join(home, ".local/bin/devmoter");
  assert.equal(mode(target), 0o755);
  assert.match(readFileSync(target, "utf8"), /Managed by DevMoter HOME/);
  assert.deepEqual(readdirSync(path.join(home, ".local/bin")).filter((name) => name.startsWith(".devmoter-install.")), []);
});

test("systemd installer creates owner-only env configuration and can repair loose permissions", () => {
  const home = tempHome("devmoter-install-systemd-");
  const config = path.join(home, "config");
  const bin = path.join(home, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "systemctl"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(bin, "systemctl"), 0o755);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: config, PATH: `${bin}:${process.env.PATH ?? ""}` };
  const script = path.join(root, "scripts/install-systemd-user.sh");
  const first = spawnSync("bash", [script], { env, encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  const envDir = path.join(config, "devmoter-home");
  const envFile = path.join(envDir, "env");
  assert.equal(mode(envDir), 0o700);
  assert.equal(mode(envFile), 0o600);

  writeFileSync(envFile, "PRIVATE_OPERATOR_NOTE=do-not-print\n", { flag: "a" });
  chmodSync(envFile, 0o644);
  const second = spawnSync("bash", [script], { env, encoding: "utf8" });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(mode(envFile), 0o600);
  assert.doesNotMatch(second.stdout, /do-not-print/, "rendered units do not echo operator env contents");
});

test("systemd installer refuses a symlinked env file instead of following it", () => {
  const home = tempHome("devmoter-install-symlink-");
  const config = path.join(home, "config");
  const envDir = path.join(config, "devmoter-home");
  mkdirSync(envDir, { recursive: true });
  const outside = path.join(home, "outside-env");
  writeFileSync(outside, "DEVMOTER_HOME_PORT=8788\n");
  symlinkSync(outside, path.join(envDir, "env"));
  const result = spawnSync("bash", [path.join(root, "scripts/install-systemd-user.sh"), "--print"], {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: config },
    encoding: "utf8"
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symlinked or non-regular/);
});

test("distribution scripts keep secret writes private and deletion guarded", () => {
  const setup = readFileSync(path.join(root, "scripts/setup-modules.sh"), "utf8");
  assert.match(setup, /write_private/);
  assert.match(setup, /chmod 700/);
  assert.doesNotMatch(setup, /printf 'API_SERVER_KEY=%s\\n' "\$key" >/);

  const build = readFileSync(path.join(root, "scripts/build-security-agent.sh"), "utf8");
  assert.match(build, /\.devmoter-managed/);
  assert.match(build, /rm -rf -- "\$TARGET_DIR"/);
  assert.match(build, /DevMoter 管理と確認できないため削除しません/);

  const update = readFileSync(path.join(root, "scripts/devmoter-up.sh"), "utf8");
  assert.match(update, /loopback_url/);
  assert.match(update, /u\.username \|\| u\.password/);
});

test("the only root CI workflow uses read-only credentials and does not expose secrets", () => {
  // The intended workflow content lives in docs/qa until a workflow-scoped
  // token can land it in .github/workflows (this token lacks workflow scope).
  const workflow = readFileSync(path.join(root, "docs/qa/security-agent-workflow.yml"), "utf8");
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.equal((workflow.match(/persist-credentials: false/g) ?? []).length, 2);
  assert.doesNotMatch(workflow, /\$\{\{\s*secrets\./);
  assert.doesNotMatch(workflow, /printenv|env\s*\|\s*sort|::add-mask::/);
});
