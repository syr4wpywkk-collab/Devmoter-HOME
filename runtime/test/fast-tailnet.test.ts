import { test } from "node:test";
import assert from "node:assert/strict";
import { loadRuntimeConfig } from "../src/config.ts";
import { planFastTailnet, checkFastServe, patchFastTailnetEnv } from "../src/fast-tailnet.ts";

const config = loadRuntimeConfig({ envFile: "/unused", exists: () => false, processEnv: {
  DEVMOTER_HOME_AUTH: "required", DEVMOTER_HOME_ALLOWED_HOSTS: "home.test.ts.net",
  DEVMOTER_SECURITY_AGENT_SIGN_IN_USER: "owner", DEVMOTER_HOME_MODULES: "fast"
}});
const node = (name: string, id: string) => ({ BackendState: "Running", Self: { DNSName: name + ".", ID: id } });
const home = node("home.test.ts.net", "one"), fast = node("fast.test.ts.net", "two");
test("only distinct registered FAST node is accepted", () => {
  assert.deepEqual(planFastTailnet(config, home, fast), { origin: "https://fast.test.ts.net", target: "http://127.0.0.1:8787" });
  assert.throws(() => planFastTailnet(config, home, home));
  assert.throws(() => planFastTailnet(config, home, node("fast.test.ts.net", "one")));
  assert.throws(() => planFastTailnet(config, home, { ...fast, BackendState: "Stopped" }));
});
test("Serve validation accepts only the intended private HTTPS root", () => {
  const o = "https://fast.test.ts.net", t = "http://127.0.0.1:8787";
  const good = { TCP: { "443": { HTTPS: true } }, Web: { "fast.test.ts.net:443": { Handlers: { "/": { Proxy: t } } } } };
  assert.equal(checkFastServe({}, o, t), "empty");
  assert.equal(checkFastServe(good, o, t), "ready");
  assert.throws(() => checkFastServe({ ...good, AllowFunnel: { "fast.test.ts.net:443": true } }, o, t));
  assert.throws(() => checkFastServe(good, o, "http://127.0.0.1:9999"));
  assert.throws(() => checkFastServe({ ...good, TCP: { ...good.TCP, "80": {} } }, o, t));
});
test("config patch preserves unrelated settings and removes conflicting basic config", () => {
  const text = patchFastTailnetEnv("KEEP=1\nDEVMOTER_HOME_FAST_UI_EXPERIMENTAL=1\nDEVMOTER_HOME_FAST_UI_ORIGIN=https://home.test.ts.net\n", "https://fast.test.ts.net");
  assert.match(text, /^KEEP=1\n/);
  assert.match(text, /DEVMOTER_HOME_FAST_FULL_URL=https:\/\/fast.test.ts.net/);
  assert.match(text, /DEVMOTER_HOME_FAST_UI_EXPERIMENTAL=0/);
  assert.doesNotMatch(text, /home.test.ts.net/);
});
