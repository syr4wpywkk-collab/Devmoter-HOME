import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { createHash } from "node:crypto";
import { createFastSsoBroker, FAST_SSO_PREFIX } from "../server/fast-sso.ts";
import type { HomeAuth } from "../server/home-auth.ts";
const home = "https://home.test.ts.net", fast = "https://fast.test.ts.net";
const proof = "b".repeat(64), state = "a".repeat(64);
const challenge = createHash("sha256").update(proof).digest("hex");
const token = "dsasvc_" + "c".repeat(64);
test("FAST SSO requires MFA, binds code to proof, consumes once, and rechecks parent", async () => {
  let live = true, mfa = false;
  const auth: Pick<HomeAuth, "mode" | "check" | "checkWorkspaceSession"> = {
    mode: "required",
    check: async () => ({ id: "parent", user: "owner", method: "passkey", mfa, thisDevice: true, current: true, suspicious: false, state: "active", issuedAt: "", lastSeen: "", expiresAt: new Date(Date.now()+3600000).toISOString() }),
    checkWorkspaceSession: async () => live ? 200 : 401
  };
  const handler = createFastSsoBroker({ DEVMOTER_HOME_FAST_SSO_ORIGIN: home, DEVMOTER_HOME_FAST_FULL_URL: fast, DEVMOTER_SECURITY_AGENT_SIGN_IN_USER: "owner", DEVMOTER_HOME_SECURITY_URL: "http://127.0.0.1:8795" }, auth,
    async (url, init) => { assert.match(String(url), /principal=agent%3Afast-codex/); return Response.json({ allowed: new Headers(init?.headers).get("authorization") === "Bearer " + token }); });
  const server = createServer((req,res) => { void handler(req,res,new URL(req.url || "/",home)); });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const port = (server.address() as {port:number}).port;
  const call = (route: string, headers: Record<string,string>, data: string) => new Promise<{status:number; text:string}>((resolve,reject) => {
    const req = request({ hostname:"127.0.0.1", port, path:FAST_SSO_PREFIX+route, method:"POST", headers }, res => { let text="";res.setEncoding("utf8");res.on("data",c=>text+=c);res.on("end",()=>resolve({status:res.statusCode||0,text})); });req.on("error",reject);req.end(data);
  });
  const browser = { host:"home.test.ts.net",origin:home,"content-type":"application/x-www-form-urlencoded",cookie:"devmoter_home_device=home-test-device" };
  const svc = { host:"127.0.0.1:"+port,authorization:"Bearer "+token,"content-type":"application/json" };
  const form = new URLSearchParams({state,challenge}).toString();
  try {
    assert.equal((await call("/mint",browser,form)).status,401);
    mfa=true;
    assert.equal((await call("/mint",{...browser,origin:fast},form)).status,403);
    const minted=await call("/mint",browser,form);assert.equal(minted.status,200);
    const code=/name="code" value="(dmfsc_[a-f0-9]{64})"/.exec(minted.text)?.[1];assert.ok(code);
    assert.equal((await call("/redeem",svc,JSON.stringify({code,state,proof:"d".repeat(64)}))).status,403);
    assert.equal((await call("/redeem",{...svc,origin:fast},JSON.stringify({code,state,proof}))).status,403);
    const redeemed=await call("/redeem",svc,JSON.stringify({code,state,proof}));assert.equal(redeemed.status,200);
    const {grant}=JSON.parse(redeemed.text);
    assert.equal((await call("/redeem",svc,JSON.stringify({code,state,proof}))).status,403);
    assert.equal((await call("/verify",svc,JSON.stringify({grant}))).status,200);
    live=false;
    assert.equal((await call("/verify",svc,JSON.stringify({grant}))).status,401);
    live=true;
    assert.equal((await call("/verify",svc,JSON.stringify({grant}))).status,401);
  } finally { server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r())); }
});
