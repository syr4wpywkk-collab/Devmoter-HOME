import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const homePage = readFileSync(new URL("../src/pages/HomePage.tsx", import.meta.url), "utf8");
const securityCenter = readFileSync(new URL("../src/features/security/SecurityCenter.tsx", import.meta.url), "utf8");
const recentActivity = readFileSync(new URL("../src/features/activity/RecentActivity.tsx", import.meta.url), "utf8");
const systemOverview = readFileSync(new URL("../src/features/overview/SystemOverview.tsx", import.meta.url), "utf8");
const integrationDashboard = readFileSync(new URL("../src/features/integration/IntegrationDashboard.tsx", import.meta.url), "utf8");

test("HomePage renders SecurityCenter and RecentActivity in compact mode (#459)", () => {
  assert.match(homePage, /<SecurityCenter[\s\S]*?compact\b/);
  assert.match(homePage, /<RecentActivity[\s\S]*?compact\b/);
});

test("SecurityCenter compact mode omits capabilities list and recovery CLI section (#459)", () => {
  assert.match(securityCenter, /\{!compact && module \?/);
  assert.match(securityCenter, /\{!compact \? \(\s*<div className="dm-security__recovery">/);
});

test("RecentActivity compact mode links to #/activity and omits full 5-feed grid (#459)", () => {
  assert.match(recentActivity, /compact = false/);
  assert.match(recentActivity, /routeHref\("activity"\)/);
  assert.match(recentActivity, /dm-activity--compact/);
});

test("SystemOverview removes redundant dm-summary-bar (#459)", () => {
  assert.ok(!systemOverview.includes("dm-summary-bar"));
});

test("IntegrationDashboard deduplicates equivalent versionRange and targetVersion (#459)", () => {
  assert.match(integrationDashboard, /row\.versionRange !== row\.targetVersion && row\.versionRange !== `\^\$\{row\.targetVersion\}`/);
});
