import assert from "node:assert/strict";
import test from "node:test";
import { describeSecurityRule, SECURITY_RULE_CATALOG } from "../src/features/security/rule-catalog.ts";

test("security rule catalog provides JP/EN purpose, meaning, and howToCheck for known rules", () => {
  for (const ruleId of Object.keys(SECURITY_RULE_CATALOG)) {
    const ja = describeSecurityRule(ruleId, "ja", "checked");
    const en = describeSecurityRule(ruleId, "en", "checked");
    assert.equal(ja.statusLabel, "検査済み");
    assert.equal(en.statusLabel, "Checked");
    assert.ok(ja.purpose.length > 0 && ja.meaning.length > 0 && ja.howToCheck.length > 0);
    assert.ok(en.purpose.length > 0 && en.meaning.length > 0 && en.howToCheck.length > 0);
  }
});

test("security rule catalog distinguishes unexecuted vs checked and handles unknown rule IDs safely", () => {
  const unexecuted = describeSecurityRule("UNKNOWN_RULE_ID", "ja", "unexecuted");
  assert.equal(unexecuted.executionState, "unexecuted");
  assert.equal(unexecuted.statusLabel, "未実行");
  assert.ok(unexecuted.purpose.length > 0);

  const enUnexecuted = describeSecurityRule("UNKNOWN_RULE_ID", "en", "unexecuted");
  assert.equal(enUnexecuted.statusLabel, "Not executed");
});
