import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigError, DEFAULT_HOST, DEFAULT_PORT } from "../server/config.ts";
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  readHomeRuntimeConfig
} from "../server/config-schema.ts";

test("readHomeRuntimeConfig returns safe defaults", () => {
  const cfg = readHomeRuntimeConfig({});
  assert.equal(cfg.host, DEFAULT_HOST);
  assert.equal(cfg.port, DEFAULT_PORT);
  assert.equal(cfg.authMode, "off");
  assert.equal(cfg.allowedHosts.size, 0);
  assert.equal(cfg.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(cfg.maxBodyBytes, DEFAULT_MAX_BODY_BYTES);
});

test("readHomeRuntimeConfig parses valid custom bounds and required auth", () => {
  const cfg = readHomeRuntimeConfig({
    DEVMOTER_HOME_AUTH: "required",
    DEVMOTER_HOME_ALLOWED_HOSTS: "pc.tailnet.ts.net",
    DEVMOTER_HOME_REQUEST_TIMEOUT_MS: "5000",
    DEVMOTER_HOME_MAX_BODY_BYTES: "65536"
  });
  assert.equal(cfg.authMode, "required");
  assert.ok(cfg.allowedHosts.has("pc.tailnet.ts.net"));
  assert.equal(cfg.requestTimeoutMs, 5000);
  assert.equal(cfg.maxBodyBytes, 65536);
});

test("readHomeRuntimeConfig rejects out-of-range numeric settings", () => {
  assert.throws(
    () => readHomeRuntimeConfig({ DEVMOTER_HOME_REQUEST_TIMEOUT_MS: "100" }),
    ConfigError
  );
  assert.throws(
    () => readHomeRuntimeConfig({ DEVMOTER_HOME_MAX_BODY_BYTES: "512" }),
    ConfigError
  );
  assert.throws(
    () => readHomeRuntimeConfig({ DEVMOTER_HOME_MAX_BODY_BYTES: "not-a-number" }),
    ConfigError
  );
});
