#!/usr/bin/env node
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MockDecisionProvider } from "./providers/mock.ts";
import { presetProvider } from "./providers/systemone.ts";
import { createDecideServer } from "./server.ts";
import { DecisionService } from "./service.ts";
import type { SecurityAgentStatus } from "./policy.ts";

const dataDir = process.env.DECIDE_DATA_DIR ?? join(homedir(), ".devmoter", "decide");
const port = Number(process.env.DECIDE_PORT ?? 8765);
const securityUrl = process.env.DECIDE_SECURITY_AGENT_HEALTH_URL;

async function securityStatus(): Promise<SecurityAgentStatus> {
  if (!securityUrl || !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(securityUrl)) return "unknown";
  try {
    const r = await fetch(securityUrl, { signal: AbortSignal.timeout(2000) });
    return r.ok ? "running" : "stopped";
  } catch {
    return "stopped";
  }
}

const service = new DecisionService({
  dataDir,
  providers: [new MockDecisionProvider(), presetProvider("typesafe"), presetProvider("opencode"), presetProvider("openrouter")],
  securityStatus,
});
const staticDir = process.env.DECIDE_STATIC_DIR ?? resolve(import.meta.dirname, "../../../apps/agent/decide/dist");
const { server, token } = createDecideServer({ service, token: process.env.DECIDE_TOKEN, staticDir });
server.listen(port, "127.0.0.1", () => {
  const shown = process.env.DECIDE_TOKEN ? "<DECIDE_TOKEN>" : token;
  console.log(`DevMoter Decide on http://127.0.0.1:${port}/?token=${shown} (data: ${dataDir})`);
});
