// Scripted DNS answers for the DNS-rebinding regression test.
// The target hostname resolves to exactly one controlled public address;
// anything else fails, so a second resolution cannot silently succeed.
//
// Supports both call shapes the generated server and Node's promise API
// use: the callback form `lookup(host, opts, cb)` and the promise form
// `lookup(host, opts)` (which `node:dns/promises` callers await).
export function lookup(hostname, options, callback) {
  if (typeof options === "function") { callback = options; options = {}; }
  const target = process.env.REBIND_TARGET_HOST;
  const pinned = process.env.REBIND_PINNED_IP;
  const resolveValue = () => {
    if (hostname !== target || !pinned) {
      const error = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
      error.code = "ENOTFOUND";
      throw error;
    }
    if (options && options.all) return [{ address: pinned, family: 4 }];
    return { address: pinned, family: 4 };
  };
  if (typeof callback === "function") {
    try {
      const value = resolveValue();
      if (options && options.all) return callback(null, value);
      return callback(null, value.address, value.family);
    } catch (error) { return callback(error); }
  }
  return new Promise((resolvePromise, reject) => {
    try { resolvePromise(resolveValue()); } catch (error) { reject(error); }
  });
}

export default { lookup };
