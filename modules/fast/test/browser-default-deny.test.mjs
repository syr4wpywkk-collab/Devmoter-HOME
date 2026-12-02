import test from "node:test";
import assert from "node:assert/strict";
import { decideBrowserAction } from "../server/browser-agent.mjs";
import { createPolicyEngine } from "../server/workspace-control.mjs";

// AC-1 regression tests (issue #503): agent browser actions are default-deny.
// An action is allowed only by an explicit matching allow rule; every
// no-decision path (no evaluator, null result, no match) must deny.

const RECORD = { capabilities: ["browser.read", "browser.act"] };
const READ_TYPE = "dom"; // browser.read
const ACT_TYPE = "click"; // browser.act

test("AC-1 no policy evaluator at all denies read and act", () => {
  for (const type of [READ_TYPE, ACT_TYPE]) {
    const result = decideBrowserAction({ record: RECORD, type });
    assert.equal(result.decision, "deny", type);
    assert.equal(result.code, "policy_default_deny", type);
  }
  // An explicit undefined is the same as a missing evaluator.
  assert.equal(decideBrowserAction({ record: RECORD, type: ACT_TYPE, decide: undefined }).decision, "deny");
  assert.equal(decideBrowserAction({ record: RECORD, type: ACT_TYPE, decide: null }).decision, "deny");
});

test("AC-1 evaluator returning null (no policy) denies", () => {
  for (const type of [READ_TYPE, ACT_TYPE]) {
    const result = decideBrowserAction({ record: RECORD, type, decide: () => null });
    assert.equal(result.decision, "deny", type);
    assert.equal(result.code, "policy_default_deny", type);
  }
});

test("AC-1 unmatched action denies with the real policy engine", () => {
  // Empty rule set: the engine reports a no-match for everything.
  const empty = createPolicyEngine([]);
  for (const type of [READ_TYPE, ACT_TYPE]) {
    const result = decideBrowserAction({ record: RECORD, type, decide: input => empty.decide(input) });
    assert.equal(result.decision, "deny", type);
    assert.equal(result.code, "policy_default_deny", type);
  }
  // Rules for other tools/actions do not leak an allow into the browser.
  const other = createPolicyEngine([
    { id: "allow-shell", tool: "shell", action: "browser.act", effect: "allow" },
    { id: "allow-read", tool: "browser", action: "browser.read", effect: "allow" }
  ]);
  assert.equal(decideBrowserAction({ record: RECORD, type: ACT_TYPE, decide: input => other.decide(input) }).decision, "deny");
});

test("AC-1 explicit allow rule still allows, per capability", () => {
  const engine = createPolicyEngine([
    { id: "allow-read", tool: "browser", action: "browser.read", effect: "allow" },
    { id: "allow-act", tool: "browser", action: "browser.act", effect: "allow" }
  ]);
  const read = decideBrowserAction({ record: RECORD, type: READ_TYPE, decide: input => engine.decide(input) });
  assert.equal(read.decision, "allow");
  assert.equal(read.ruleId, "allow-read");
  const act = decideBrowserAction({ record: RECORD, type: ACT_TYPE, decide: input => engine.decide(input) });
  assert.equal(act.decision, "allow");
  assert.equal(act.ruleId, "allow-act");

  // An allow for read alone does not allow act.
  const readOnly = createPolicyEngine([
    { id: "allow-read", tool: "browser", action: "browser.read", effect: "allow" }
  ]);
  assert.equal(decideBrowserAction({ record: RECORD, type: READ_TYPE, decide: input => readOnly.decide(input) }).decision, "allow");
  assert.equal(decideBrowserAction({ record: RECORD, type: ACT_TYPE, decide: input => readOnly.decide(input) }).decision, "deny");
});

test("AC-1 explicit deny and ask still win over any default", () => {
  const engine = createPolicyEngine([
    { id: "deny-act", tool: "browser", action: "browser.act", effect: "deny" },
    { id: "ask-read", tool: "browser", action: "browser.read", effect: "ask" }
  ]);
  assert.equal(decideBrowserAction({ record: RECORD, type: ACT_TYPE, decide: input => engine.decide(input) }).code, "policy_denied");
  assert.equal(decideBrowserAction({ record: RECORD, type: READ_TYPE, decide: input => engine.decide(input) }).code, "approval_unavailable");
});
