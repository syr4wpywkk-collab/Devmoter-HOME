import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedHostHeader, isLoopbackHost, parseLoopbackUrl } from "../server/loopback.ts";
import { ConfigError, DEFAULT_HOST, DEFAULT_PORT, readAllowedHosts, readServerConfig } from "../server/config.ts";

test("loopback hosts", () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost"]) assert.ok(isLoopbackHost(host), host);
  for (const host of ["0.0.0.0", "::", "192.168.1.2", "example.com", "localhost.example.com", ""]) assert.ok(!isLoopbackHost(host), host);
});

test("probe URLs must be loopback http(s) without credentials", () => {
  assert.equal(parseLoopbackUrl("http://127.0.0.1:8787")?.origin, "http://127.0.0.1:8787");
  assert.equal(parseLoopbackUrl("http://10.0.0.1:8787"), null);
  assert.equal(parseLoopbackUrl("http://user:pass@127.0.0.1:8787"), null);
  assert.equal(parseLoopbackUrl("file:///etc/passwd"), null);
  assert.equal(parseLoopbackUrl("not a url"), null);
  assert.equal(parseLoopbackUrl(undefined), null);
});

test("Host header guard blocks DNS rebinding names", () => {
  assert.ok(isAllowedHostHeader("127.0.0.1:8790"));
  assert.ok(isAllowedHostHeader("localhost:8790"));
  assert.ok(isAllowedHostHeader("[::1]:8790"));
  assert.ok(!isAllowedHostHeader("evil.example:8790"));
  assert.ok(!isAllowedHostHeader(undefined));
});

test("server config defaults to loopback and refuses public binds", () => {
  assert.deepEqual(readServerConfig({}), { host: DEFAULT_HOST, port: DEFAULT_PORT });
  assert.equal(readServerConfig({ DEVMOTER_HOME_PORT: "9000" }).port, 9000);
  assert.equal(readServerConfig({ DEVMOTER_HOME_HOST: "[::1]" }).host, "::1");
  assert.throws(() => readServerConfig({ DEVMOTER_HOME_HOST: "0.0.0.0" }), ConfigError);
  assert.throws(() => readServerConfig({ DEVMOTER_HOME_PORT: "70000" }), ConfigError);
  assert.throws(() => readServerConfig({ DEVMOTER_HOME_PORT: "abc" }), ConfigError);
});

test("startup config fails closed on auth typos and proxy hosts without required auth", () => {
  assert.equal(readServerConfig({ DEVMOTER_HOME_AUTH: "off" }).port, DEFAULT_PORT);
  assert.equal(readServerConfig({ DEVMOTER_HOME_AUTH: " required " }).port, DEFAULT_PORT);
  assert.throws(() => readServerConfig({ DEVMOTER_HOME_AUTH: "require" }), /must be off or required/);
  assert.throws(() => readServerConfig({ DEVMOTER_HOME_ALLOWED_HOSTS: "pc.tailnet.ts.net" }), /requires DEVMOTER_HOME_AUTH=required/);
  assert.throws(
    () => readServerConfig({ DEVMOTER_HOME_ALLOWED_HOSTS: "pc.tailnet.ts.net", DEVMOTER_HOME_AUTH: "off" }),
    /requires DEVMOTER_HOME_AUTH=required/
  );
  assert.equal(
    readServerConfig({ DEVMOTER_HOME_ALLOWED_HOSTS: "pc.tailnet.ts.net", DEVMOTER_HOME_AUTH: "required" }).port,
    DEFAULT_PORT
  );
});

test("configured proxy names pass the Host header guard, nothing else does", () => {
  const allowed = readAllowedHosts({ DEVMOTER_HOME_ALLOWED_HOSTS: " Mari-PC.tail1234.ts.net. , other.example " });
  assert.deepEqual([...allowed], ["mari-pc.tail1234.ts.net", "other.example"]);
  assert.ok(isAllowedHostHeader("mari-pc.tail1234.ts.net", allowed));
  assert.ok(isAllowedHostHeader("MARI-PC.tail1234.ts.net:443", allowed));
  assert.ok(isAllowedHostHeader("127.0.0.1:8788", allowed));
  assert.ok(!isAllowedHostHeader("evil.ts.net", allowed));
  assert.ok(!isAllowedHostHeader("mari-pc.tail1234.ts.net.evil.example", allowed));
  assert.ok(!isAllowedHostHeader("mari-pc.tail1234.ts.net"));
  assert.equal(readAllowedHosts({}).size, 0);
  for (const bad of ["*.ts.net", "10.0.0.1", "host:443", "http://a.example", "single"]) {
    assert.throws(() => readAllowedHosts({ DEVMOTER_HOME_ALLOWED_HOSTS: bad }), ConfigError, bad);
  }
});
