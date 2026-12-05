import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePreferences, serializePreferences, defaultLocale } from "../src/hooks/preferences.ts";
import { parseRoute } from "../src/hooks/route.ts";
import { filterCommands, type Command } from "../src/features/command-palette/commands.ts";
import { QUICK_ACTIONS } from "../src/features/quick-actions/actions.ts";
import { deriveNotices } from "../src/features/notifications/notifications.ts";
import { messages } from "../src/i18n/messages.ts";
import { recoverySteps } from "../src/features/auth/recovery-methods.ts";
import { collapseHistory, depthOf, groupBySubject, splitPrincipal } from "../src/features/permissions/model.ts";
import { coverageGaps, dayChoices, groupFindingsByPriority, paginateFindings, visibleFindings } from "../src/features/detection/model.ts";

test("preferences keep only known non-sensitive fields", () => {
  const prefs = parsePreferences(JSON.stringify({ theme: "dark", locale: "en", sidebarCollapsed: true, token: "abc" }), "ja");
  assert.deepEqual(prefs, { theme: "dark", locale: "en", sidebarCollapsed: true });
  assert.ok(!serializePreferences({ ...prefs, token: "abc" } as never).includes("abc"));
  assert.deepEqual(parsePreferences("{broken", "ja"), { theme: "system", locale: "ja", sidebarCollapsed: false });
  assert.deepEqual(parsePreferences(JSON.stringify({ theme: "neon" }), "en").theme, "system");
  assert.equal(defaultLocale(["en-US"]), "en");
  assert.equal(defaultLocale(["ja-JP", "en"]), "ja");
});

test("routes fall back to home", () => {
  assert.equal(parseRoute("#/security"), "security");
  assert.equal(parseRoute("#/nope"), "home");
  assert.equal(parseRoute(""), "home");
});

test("command search is case and width insensitive", () => {
  const commands: Command[] = [
    { id: "a", group: "modules", label: "DevMoter FAST", keywords: "開発", icon: "code" },
    { id: "b", group: "modules", label: "DevMoter BASE", icon: "database" }
  ];
  assert.deepEqual(filterCommands(commands, "ｆａｓｔ").map((c) => c.id), ["a"]);
  assert.deepEqual(filterCommands(commands, "devmoter 開発").map((c) => c.id), ["a"]);
  assert.equal(filterCommands(commands, "").length, 2);
});

test("quick actions route to related existing screens", () => {
  assert.equal(QUICK_ACTIONS.length, 8);
  assert.deepEqual(QUICK_ACTIONS.map((a) => [a.id, a.target]), [
    ["new-project", "development"],
    ["ai-session", "development"],
    ["launch-agent", "agent"],
    ["manage-databases", "database"],
    ["create-document", "office"],
    ["calculator", "mathematics"],
    ["security-audit", "security"],
    ["backup-recovery", "security"]
  ]);
  for (const action of QUICK_ACTIONS) {
    assert.ok(messages.ja[action.detail] && messages.en[action.detail], action.id);
    assert.ok(messages.ja[action.destinationLabel] && messages.en[action.destinationLabel], action.id);
  }
});

test("ja module state labels are localized", () => {
  assert.equal(messages.ja["state.running"], "稼働中");
  assert.equal(messages.ja["state.stopped"], "停止中");
  assert.equal(messages.ja["state.unavailable"], "未接続");
  assert.equal(messages.ja["state.error"], "エラー");
  assert.equal(messages.ja["state.not-integrated"], "未統合");
});

test("notices never claim safety", () => {
  assert.deepEqual(deriveNotices("disconnected", null, []).map((n) => n.id), ["api-offline"]);
});

test("ja messages avoid internal terms, env vars, untranslated labels, and fragmented badges (#463)", () => {
  const jaValues = Object.values(messages.ja);
  for (const forbidden of ["canonical", "統合レポートの入れ物", "DEVMOTER_HOME_AUTH", "DEVMOTER_HOME_FAST_URL", "DEVMOTER_PASSKEY_", "Unreported", "App state"]) {
    assert.equal(jaValues.some((v) => v.includes(forbidden)), false, `unexpected term in ja messages: ${forbidden}`);
  }
  for (const oldBadge of ["未宣言", "未報告", "未評価", "未検証", "利用不可", "取得失敗"]) {
    assert.equal(jaValues.includes(oldBadge), false, `unexpected fragmented badge in ja messages: ${oldBadge}`);
  }
});

test("ja and en catalogs have the same keys", () => {
  assert.deepEqual(Object.keys(messages.en).sort(), Object.keys(messages.ja).sort());
});

test("security summary never shows ok without a connected agent", async () => {
  const { securitySummary } = await import("../src/features/security/summary.ts");
  const base = { selfChecks: [] };
  assert.equal(securitySummary(undefined), "unavailable");
  assert.equal(securitySummary({ ...base, agent: "not-connected", assessment: "unknown" }), "not-connected");
  assert.equal(securitySummary({ ...base, agent: "unreachable", assessment: "unknown" }), "unreachable");
  assert.equal(securitySummary({ ...base, agent: "connected", assessment: "unknown" }), "partial");
  assert.equal(securitySummary({ ...base, agent: "connected", assessment: "attention" }), "attention");
  assert.equal(securitySummary({ ...base, agent: "connected", assessment: "ok" }), "ok");
});

test("passkey payloads round-trip through base64url", async () => {
  const { fromB64url, toB64url } = await import("../src/services/passkey.ts");
  const bytes = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
  const enc = toB64url(bytes);
  assert.doesNotMatch(enc, /[+/=]/);
  assert.deepEqual([...fromB64url(enc)], [...bytes]);
  assert.equal(toB64url(new TextEncoder().encode("ab?")), "YWI_");
  const { hostMatchesRpId } = await import("../src/services/passkey.ts");
  assert.ok(hostMatchesRpId("localhost", "localhost"));
  assert.ok(hostMatchesRpId("home.devmoter.lan", "devmoter.lan"));
  assert.ok(!hostMatchesRpId("127.0.0.1", "localhost"));
  assert.ok(!hostMatchesRpId("evildevmoter.lan", "devmoter.lan"));
  const { passkeyOriginAccepted } = await import("../src/services/passkey.ts");
  assert.ok(passkeyOriginAccepted("http://localhost:8788", "localhost", ["http://localhost:8788", "http://localhost:8790"], true));
  assert.ok(!passkeyOriginAccepted("http://localhost:9999", "localhost", ["http://localhost:8788"], true), "a matching host is not enough: the exact origin must be configured");
  assert.ok(!passkeyOriginAccepted("http://127.0.0.1:8788", "localhost", ["http://127.0.0.1:8788"], true), "an IP literal cannot use the localhost RP ID");
  assert.ok(!passkeyOriginAccepted("https://home.example", "example.com", ["https://home.example"], false), "insecure contexts are refused");
});

test("permission groups put risky subjects first and the owner last, with delegation depth", () => {
  const g = (id: string, subject: string, extra: Partial<import("@devmoter/contracts").HomePermissionGrant> = {}) => ({
    id, subject, effect: "allow" as const, actions: ["read"], resource: "project:*", grantedBy: "user:owner", parent: "", state: "active" as const,
    delegable: false, createdAt: "", expiresAt: "", revokedAt: "", ...extra
  });
  const grants = [g("o1", "user:owner", { grantedBy: "service:security-agent/core" }), g("a1", "agent:a"), g("b1", "agent:b"), g("b2", "subagent:b/1", { parent: "b1" }), g("x", "agent:c", { state: "revoked" })];
  const groups = groupBySubject(grants, [{ kind: "ai_admin", severity: "high", grantId: "b1", subject: "agent:b" }]);
  assert.deepEqual(groups.map((x) => x.subject), ["agent:b", "agent:a", "subagent:b/1", "user:owner"]);
  assert.equal(groups.at(-1)!.owner, true);
  const byId = new Map(grants.map((x) => [x.id, x]));
  assert.equal(depthOf(byId.get("b2")!, byId), 1);
  assert.deepEqual(splitPrincipal("mcp_server:git:local"), { kind: "mcp_server", id: "git:local" });
});

test("permission history folds the owner bootstrap into one row", () => {
  const h = (grantId: string, kind = "bootstrap", at = "t1") => ({ at, actor: "service:security-agent/core", kind, grantId, subject: "" });
  const rows = collapseHistory([h("o1"), h("o2"), h("o3"), h("a1", "grant"), h("o4", "bootstrap", "t2"), { ...h("gone", "revoke", "t3"), subject: "agent:old" }], (id) => (id.startsWith("o") ? "user:owner" : "agent:a"));
  assert.deepEqual(rows.map((r) => [r.kind, r.subject, r.count]), [["bootstrap", "user:owner", 3], ["grant", "agent:a", 1], ["bootstrap", "user:owner", 1], ["revoke", "agent:old", 1]]);
});

test("recovery methods point to the offline recovery tool and flag what is due", () => {
  const status = { keysActive: 1, backupEngine: true, backupProtection: null, keys: [{ id: "rk1", createdAt: "", lastTestedAt: null, rotationDue: false, testDue: true }], lastBackup: null, schedule: null, backupOverdue: false, lastRestoreTest: null, incidentsUnresolved: 0 };
  const steps = recoverySteps(status, "alice");
  assert.deepEqual(steps.map((s) => [s.label, !!s.due]), [["auth.recovery.test", true], ["auth.recovery.rotate", false], ["auth.recovery.add", false], ["auth.recovery.resetPassword", false], ["auth.recovery.resetMfa", false]]);
  assert.ok(steps.every((s) => s.command.startsWith("devmoter recovery ")));
  assert.equal(steps.at(-1)!.command, "devmoter recovery account reset --user alice --clear-mfa");
  const two = recoverySteps({ ...status, keysActive: 2, keys: [{ ...status.keys[0]!, testDue: true, rotationDue: true }, { ...status.keys[0]!, id: "rk2", testDue: true }] }, "alice");
  assert.deepEqual(two.slice(0, 3).map((s) => [s.label, !!s.due]), [["auth.recovery.test", true], ["auth.recovery.rotate", true], ["auth.recovery.revoke", false]], "another key's test stays due");
  assert.deepEqual(recoverySteps({ ...status, keysActive: 0, keys: [] }, "x").map((s) => s.label), ["auth.recovery.create", "auth.recovery.resetPassword", "auth.recovery.resetMfa"]);
  assert.deepEqual(recoverySteps(null, "a b;rm").map((s) => s.command), ["devmoter recovery account reset --user NAME", "devmoter recovery account reset --user NAME --clear-mfa"]);
  for (const s of recoverySteps(status, "alice")) assert.ok(messages.en[s.label] && messages.ja[s.label]);
});

test("static recovery guidance uses the installed commands and current HOME port", () => {
  const html = readFileSync(new URL("../recovery.html", import.meta.url), "utf8");
  assert.ok(html.includes("devmoter recovery account reset --user NAME"));
  assert.ok(html.includes("devmoter recovery key init"));
  assert.ok(html.includes("devmoter security vault init"));
  assert.ok(html.includes("devmoter security scan --root"));
  assert.ok(html.includes("8788"));
  assert.ok(!html.includes("devmoter-recovery account reset"));
  assert.ok(html.includes("systemd では 8788"));
  assert.ok(html.includes("開発サーバーでは 8790"));
  assert.ok(html.includes("DEVMOTER_HOME_PORT"));
});

test("Detection Center filters by disposition and severity, and caps expiry by decision", () => {
  const f = (fingerprint: string, severity: "low" | "high", marked: boolean) => ({
    ruleId: "r", source: "s", severity, target: "t", line: null, message: "m", fingerprint, key: fingerprint, firstSeen: "",
    disposition: marked ? { state: "false_positive" as const, reason: "x", by: "user:o", at: "", expiresAt: "" } : null
  });
  const all = [f("a", "low", false), f("b", "high", true), f("c", "high", false)];
  assert.deepEqual(visibleFindings(all, "open", "all").map((x) => x.fingerprint), ["a", "c"]);
  assert.deepEqual(visibleFindings(all, "handled", "all").map((x) => x.fingerprint), ["b"]);
  assert.deepEqual(visibleFindings(all, "all", "high").map((x) => x.fingerprint), ["b", "c"]);
  assert.deepEqual(dayChoices("accepted_risk"), [7, 30, 90]);
  assert.deepEqual(dayChoices("false_positive"), [7, 30, 90, 365]);
  const scan = (coverage: "scanned" | "failed", truncated = false) => ({ source: coverage, target: "t", coverage, findingCount: 0, truncated });
  assert.equal(coverageGaps([scan("scanned"), scan("failed"), scan("scanned", true)]).length, 2);

  // Search, grouping, and pagination (#348)
  assert.deepEqual(visibleFindings(all, "all", "all", "b").map((x) => x.fingerprint), ["b"]);
  const grouped = groupFindingsByPriority(all);
  assert.deepEqual(grouped.highPriority.map((x) => x.fingerprint), ["b", "c"]);
  assert.deepEqual(grouped.lowPriority.map((x) => x.fingerprint), ["a"]);
  const page1 = paginateFindings(all, 1, 2);
  assert.equal(page1.page, 1);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.total, 3);
  assert.deepEqual(page1.items.map((x) => x.fingerprint), ["a", "b"]);
  const page2 = paginateFindings(all, 2, 2);
  assert.deepEqual(page2.items.map((x) => x.fingerprint), ["c"]);
});

test("navigation consolidation removes redundant switcher chips, header settings gear, and duplicate sidebar toggle (#461)", async () => {
  const { readFileSync } = await import("node:fs");
  const appSrc = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const headerSrc = readFileSync(new URL("../src/layouts/Header.tsx", import.meta.url), "utf8");
  const simplePagesSrc = readFileSync(new URL("../src/pages/SimplePages.tsx", import.meta.url), "utf8");

  assert.equal(appSrc.includes("dm-module-switcher"), false);
  assert.equal(headerSrc.includes('t("header.settings")'), false);
  assert.equal(headerSrc.includes("showSecurityChip"), true);
  assert.equal(headerSrc.includes("noticeTitle"), true);
  assert.equal(simplePagesSrc.includes("settings.sidebarCollapsed"), false);
});

test("help troubleshooting, empty-state guidance, and API 401/404 error surfacing (#467)", async () => {
  const { readFileSync } = await import("node:fs");
  const appSrc = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const simplePagesSrc = readFileSync(new URL("../src/pages/SimplePages.tsx", import.meta.url), "utf8");
  const overviewHookSrc = readFileSync(new URL("../src/hooks/useOverview.ts", import.meta.url), "utf8");
  const messagesSrc = readFileSync(new URL("../src/i18n/messages.ts", import.meta.url), "utf8");

  assert.equal(simplePagesSrc.includes("help.troubleshooting.title"), true);
  assert.equal(simplePagesSrc.includes("help.trouble.moduleTitle"), true);
  assert.equal(simplePagesSrc.includes("help.trouble.authTitle"), true);
  assert.equal(overviewHookSrc.includes("errorStatus"), true);
  assert.equal(appSrc.includes("api.error.401Title"), true);
  assert.equal(appSrc.includes("api.error.404Title"), true);
  assert.equal(messagesSrc.includes("projects.fast.empty"), true);
  assert.equal(messagesSrc.includes("activity.emptyProjects"), true);
});

test("FAST workspace unauthorized guidance, setup links, and UI build status (#464)", async () => {
  const { readFileSync } = await import("node:fs");
  const fastWorkspaceSrc = readFileSync(new URL("../src/features/integration/FastWorkspace.tsx", import.meta.url), "utf8");
  const modulePageSrc = readFileSync(new URL("../src/pages/ModulePage.tsx", import.meta.url), "utf8");
  const appSrc = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.equal(fastWorkspaceSrc.includes("workspace.fast.unauthorizedReason"), true);
  assert.equal(fastWorkspaceSrc.includes("workspace.fast.authDisabledHint"), true);
  assert.equal(fastWorkspaceSrc.includes("workspace.fast.authSignInHint"), true);
  assert.equal(fastWorkspaceSrc.includes("#/settings"), true);
  assert.equal(fastWorkspaceSrc.includes("#/help"), true);
  assert.equal(modulePageSrc.includes("module.uiStatus"), true);
  assert.equal(modulePageSrc.includes("workspace.fast.openHelp"), true);
  assert.equal(appSrc.includes("<ModulePage") && appSrc.includes("auth={auth}"), true);
});
