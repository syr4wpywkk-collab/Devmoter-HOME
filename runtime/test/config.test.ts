import test from "node:test";
import assert from "node:assert/strict";
import { loadRuntimeConfig, parseEnvText, runtimePortAssignments, validateRuntimeConfig } from "../src/config.ts";

const envFile = "/config/devmoter-home/env";
const load = (text: string, processEnv: NodeJS.ProcessEnv = {}) => loadRuntimeConfig({
  envFile,
  processEnv,
  exists: () => text.length > 0,
  readFile: () => text
});

test("env parser treats input as data, keeps quoted spaces and reports duplicates", () => {
  const parsed = parseEnvText(`# comment\nDEVMOTER_HOME_PORT=9100\nQUOTED="two words"\nNOT_A_COMMAND=$(echo nope)\nQUOTED=unchanged\nQUOTED=last\ninvalid line\n`);
  assert.equal(parsed.values.DEVMOTER_HOME_PORT, "9100");
  assert.equal(parsed.values.QUOTED, "last");
  assert.equal(parsed.values.NOT_A_COMMAND, "$(echo nope)");
  assert.ok(parsed.issues.some((issue) => issue.message.includes("duplicate")));
  assert.ok(parsed.issues.some((issue) => issue.message.includes("line 7")));
});

test("file values win over process values and defaults are complete", () => {
  const config = load("DEVMOTER_HOME_PORT=9100\nDEVMOTER_FAST_PORT=9101\n", { DEVMOTER_HOME_PORT: "9200", DEVMOTER_FAST_PORT: "9201" });
  assert.equal(config.home.port.value, 9100);
  assert.equal(config.home.port.source, "file");
  assert.equal(config.modules.fast.port.value, 9101);
  assert.equal(config.security.port.value, 8795);
  assert.equal(config.boot.autostart.value, true);
  assert.equal(config.boot.autostart.source, "default");
  assert.equal(config.modules.wrapper.port.value, 8791);
  assert.deepEqual(runtimePortAssignments(config).map((item) => item.port), [9100, 8795, 8796, 9101, 49374, 8642, 8650, 8791]);
});

test("validation rejects duplicate and invalid ports, unknown modules and unsafe auth combinations", () => {
  const config = load("DEVMOTER_FAST_PORT=8788\nDEVMOTER_HOME_MODULES=fast,office\nDEVMOTER_SECURITY_AGENT=off\nDEVMOTER_HOME_AUTH=required\nOPENCODE_PORT=0\n");
  const messages = validateRuntimeConfig(config).map((issue) => issue.message).join("\n");
  assert.match(messages, /both use port 8788/);
  assert.match(messages, /unknown module/);
  assert.match(messages, /requires the Security Agent/);
  assert.match(messages, /OPENCODE_PORT must be/);
  const hostRule = load("DEVMOTER_HOME_ALLOWED_HOSTS=pc.example\n");
  assert.match(validateRuntimeConfig(hostRule).map((issue) => issue.message).join("\n"), /requires DEVMOTER_HOME_AUTH=required/);
  const authTypo = load("DEVMOTER_HOME_AUTH=require\n");
  assert.match(validateRuntimeConfig(authTypo).map(issue => issue.message).join("\n"), /must be off or required/);
  const spacedAuth = load("DEVMOTER_HOME_AUTH=\" required \"\n");
  assert.equal(validateRuntimeConfig(spacedAuth).some(issue => issue.key === "DEVMOTER_HOME_AUTH"), false);
  const invalidBoot = load("DEVMOTER_BOOT_AUTOSTART=maybe\n");
  assert.match(validateRuntimeConfig(invalidBoot).map((issue) => issue.message).join("\n"), /DEVMOTER_BOOT_AUTOSTART must be on or off/);
  assert.equal(load("DEVMOTER_BOOT_AUTOSTART=off\n").boot.autostart.value, false);
});

test("secret-looking assignments are warnings without printing values", () => {
  const config = load("DEVMOTER_AUTH_PASSWORD=super-secret-value\nDEVMOTER_HOME_SECURITY_TOKEN_FILE=/safe/path\n");
  const issues = validateRuntimeConfig(config);
  const warning = issues.find((issue) => issue.key === "DEVMOTER_AUTH_PASSWORD");
  assert.equal(warning?.severity, "warning");
  assert.doesNotMatch(warning?.message ?? "", /super-secret-value/);
  assert.equal(issues.some((issue) => issue.key === "DEVMOTER_HOME_SECURITY_TOKEN_FILE"), false);
});

test("wrapper can be selected or disabled like the other module services", () => {
  const wrapperOnly = load("DEVMOTER_HOME_MODULES=wrapper\nDEVMOTER_WRAPPER_PORT=9107\n");
  assert.equal(wrapperOnly.modules.wrapper.enabled.value, true);
  assert.equal(wrapperOnly.modules.fast.enabled.value, false);
  assert.equal(wrapperOnly.modules.wrapper.port.value, 9107);
  assert.deepEqual(runtimePortAssignments(wrapperOnly).map((item) => item.id), ["home", "security-agent", "wrapper"]);

  const none = load("DEVMOTER_HOME_MODULES=none\n");
  assert.equal(none.modules.wrapper.enabled.value, false);
  assert.deepEqual(runtimePortAssignments(none).map((item) => item.id), ["home", "security-agent"]);
});

test("unified FAST chat configuration fails closed and requires matching owners", () => {
  const errors = (text: string) => validateRuntimeConfig(load(text)).filter(i => i.severity === "error");
  assert.ok(errors("DEVMOTER_HOME_FAST_SEND=1\n").some(i => i.key === "DEVMOTER_HOME_FAST_CHAT"));
  assert.ok(errors("DEVMOTER_HOME_FAST_CHAT=1\n").some(i => i.key === "DEVMOTER_HOME_FAST_CHAT"));
  const valid = "DEVMOTER_HOME_MODULES=fast\nDEVMOTER_HOME_AUTH=required\nDEVMOTER_SECURITY_CHAT_OWNER=owner\nDEVMOTER_SECURITY_AGENT_SIGN_IN_USER=owner\nDEVMOTER_HOME_FAST_CHAT=1\nDEVMOTER_HOME_FAST_SEND=1\n";
  assert.deepEqual(errors(valid), []);
  assert.ok(errors(valid.replace("SIGN_IN_USER=owner", "SIGN_IN_USER=other")).some(i => i.key === "DEVMOTER_HOME_FAST_CHAT"));
  assert.ok(errors(valid.replace("FAST_SEND=1", "FAST_SEND=maybe")).some(i => i.key === "DEVMOTER_HOME_FAST_SEND"));
});
