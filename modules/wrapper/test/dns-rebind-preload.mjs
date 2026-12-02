// Preload for the generated server under the DNS-rebinding regression test
// (loaded with `node --import` before server.mjs):
// 1. Registers the hook that stubs `node:dns/promises` (validation sees the
//    scripted public address only).
// 2. Wraps global fetch so a request to the target hostname is delivered to
//    loopback instead — exactly what a second, rebound DNS answer would do.
//    If the server under test still resolves at fetch time, the request lands
//    on the internal server and the test fails. If it pins the validated
//    address, fetch is never used for the upstream call and the wrapper is
//    never invoked.
import { register } from "node:module";

register("./dns-rebind-hook.mjs", import.meta.url);

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  // input may be a string, a URL, or a Request: URL objects expose .href,
  // Requests expose .url.
  const raw = typeof input === "string" ? input : (input.href ?? input.url);
  const url = new URL(raw);
  if (url.hostname === process.env.REBIND_TARGET_HOST) {
    const rebound = new URL(url.pathname + url.search, `http://127.0.0.1:${process.env.REBIND_INTERNAL_PORT}`);
    return realFetch(rebound, init);
  }
  return realFetch(input, init);
};
