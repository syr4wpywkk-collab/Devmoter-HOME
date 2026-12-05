import {test} from "node:test";
import assert from "node:assert/strict";
import {createExecutionOwnership,untrackedHomeExecution} from "../server/home-execution.mjs";
test("session-wide backend stop is isolated from standalone and other HOME sessions",()=>{
  const m=createExecutionOwnership(),a={},b={};
  m.claim("opencode","one",a);
  assert.throws(()=>m.require("opencode","one",undefined));
  assert.throws(()=>m.require("opencode","one",b));
  assert.throws(()=>m.require("opencode","existing",a));
  m.require("opencode","existing",undefined);
  m.require("opencode","one",a);
  const l=m.lock("opencode","one",a);
  assert.throws(()=>m.lock("opencode","one",a));
  l.release();
  const next=m.lock("opencode","one",a);
  l.release();assert.equal(next.current(),true);next.release();
});
test("untracked execution entrypoints deny by explicit boundary",()=>{
  for(const path of ["/api/control/autopilot","/api/automation/tasks","/api/session-control/queue","/api/advanced/models/run","/api/dev/verify","/api/terminal/sessions/abc/claim","/api/setup/execute"])assert.equal(untrackedHomeExecution("POST",path),true,path);
  for(const path of ["/api/codex/rpc","/api/llm/chat","/api/agent-runs","/api/office/ai/runs"])assert.equal(untrackedHomeExecution("POST",path),false,path);
  assert.equal(untrackedHomeExecution("GET","/api/control/runs"),false);
});
