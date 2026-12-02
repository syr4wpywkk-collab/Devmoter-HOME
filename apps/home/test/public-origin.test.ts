import { test } from "node:test";
import assert from "node:assert/strict";
import { homePublicOrigin, isJsonRequest, matchesHomeBrowserOrigin } from "../server/public-origin.ts";

test("public HOME origin follows the supported transport and exact authority", () => {
  for (const [host, origin] of [["localhost:8788","http://localhost:8788"], ["127.0.0.1:8788","http://127.0.0.1:8788"], ["[::1]:8788","http://[::1]:8788"], ["pc.example.ts.net","https://pc.example.ts.net"], ["pc.example.ts.net:8443","https://pc.example.ts.net:8443"]] as const) {
    const req = { headers: { host, origin, "sec-fetch-site": "same-origin" } };
    assert.equal(homePublicOrigin(req), origin);
    assert.equal(matchesHomeBrowserOrigin(req), true);
    assert.equal(matchesHomeBrowserOrigin({ headers: { ...req.headers, origin: origin.startsWith("https:") ? origin.replace("https:", "http:") : origin.replace("http:", "https:") } }), false);
    assert.equal(matchesHomeBrowserOrigin({ headers: { ...req.headers, origin: "https://other.example" } }), false);
    assert.equal(matchesHomeBrowserOrigin({ headers: { ...req.headers, "sec-fetch-site": "same-site" } }), false);
    assert.equal(matchesHomeBrowserOrigin({ headers: { ...req.headers, "sec-fetch-site": "cross-site" } }), false);
    assert.equal(matchesHomeBrowserOrigin({ headers: { host } }), false);
    assert.equal(matchesHomeBrowserOrigin({ headers: { host } }, true), true);
  }
  assert.equal(homePublicOrigin({ headers: { host: "bad/path" } }), null);
  assert.equal(matchesHomeBrowserOrigin({ headers: { host: "pc.example.ts.net", origin: "http://pc.example.ts.net", "x-forwarded-proto": "http" } }), false);
  assert.equal(isJsonRequest({ headers: { "content-type": "application/json; charset=utf-8" } }), true);
  assert.equal(isJsonRequest({ headers: { "content-type": "application/json-invalid" } }), false);
});
