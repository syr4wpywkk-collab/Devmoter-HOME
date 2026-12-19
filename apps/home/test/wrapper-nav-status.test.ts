import test from "node:test";
import assert from "node:assert/strict";
import { WRAPPER_NAV_STATUS_LABEL, wrapperNavStatus } from "../../wrapper/src/nav-status.ts";

test("wrapper navigation distinguishes available, host-only and planned screens (#474)", () => {
  assert.equal(wrapperNavStatus("overview", true), "available");
  assert.equal(wrapperNavStatus("create", true), "host-only");
  assert.equal(wrapperNavStatus("create", false), "available");
  assert.equal(wrapperNavStatus("analyzer", true), "host-only");
  assert.equal(wrapperNavStatus("designer", false), "planned");
  assert.equal(wrapperNavStatus("backend", false), "planned");
  assert.equal(wrapperNavStatus("databases", false), "planned");
  assert.equal(wrapperNavStatus("builds", false), "planned");
  assert.equal(wrapperNavStatus("deployments", false), "planned");
  assert.equal(WRAPPER_NAV_STATUS_LABEL["host-only"], "ホスト限定");
  assert.equal(WRAPPER_NAV_STATUS_LABEL.planned, "計画中");
});
