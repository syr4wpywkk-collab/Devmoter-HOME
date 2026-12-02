// Module customization hook for the DNS-rebinding regression test.
// Redirects the generated server's `node:dns/promises` import to the scripted
// stub so validation sees exactly one controlled answer.
const stubUrl = new URL("./dns-rebind-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "node:dns/promises") {
    return { url: stubUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
