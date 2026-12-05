import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { createServer } from "vite";
import type { ModuleStatusReport } from "@devmoter/contracts";
import { catalogModules, type ModuleDefinition } from "@devmoter/module-registry";
import type { Connection } from "../src/hooks/useOverview.ts";

const NOW = "2026-12-01T00:00:00Z";

type PanelProps = {
  module: ModuleDefinition;
  report: ModuleStatusReport | undefined;
  modules: readonly ModuleDefinition[];
  reports: readonly ModuleStatusReport[];
  connection: Connection;
};

type RenderPanel = (module: ModuleDefinition, report: ModuleStatusReport | undefined) => string;

async function withPanel(run: (renderPanel: RenderPanel) => void): Promise<void> {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("..", import.meta.url)),
    logLevel: "silent",
    appType: "custom",
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }
  });
  try {
    const [panelModule, i18nModule] = await Promise.all([
      server.ssrLoadModule("/src/features/integration/ModuleIntegrationPanel.tsx"),
      server.ssrLoadModule("/src/i18n/I18nProvider.tsx")
    ]);
    const Panel = panelModule.ModuleIntegrationPanel as ComponentType<PanelProps>;
    const Provider = i18nModule.I18nProvider as ComponentType<{ locale: "ja"; children?: ReactNode }>;
    run((module, report) => renderToString(createElement(Provider, { locale: "ja" },
      createElement(Panel, { module, report, modules: catalogModules, reports: report ? [report] : [], connection: "connected" })
    )));
  } finally {
    await server.close();
  }
}

function statusReport(id: string, extra: Record<string, unknown> = {}): ModuleStatusReport {
  return { id, state: "running", reason: "healthy", version: "0.2.0", openUrl: null, checkedAt: NOW, ...extra } as ModuleStatusReport;
}

function endpointStates(state: string, errorCode: string | null = null): Record<string, unknown> {
  const endpoint = { state, auth: "none", errorCode, retryable: true };
  return { health: endpoint, readiness: endpoint, capabilities: endpoint, summary: endpoint };
}

function count(html: string, pattern: RegExp): number {
  return (html.match(pattern) ?? []).length;
}

function operationalSummary() {
  return {
    schemaVersion: 1,
    module: "fast",
    version: "0.2.0",
    state: "online",
    generatedAt: NOW,
    capabilities: [{ id: "home-summary", status: "available" }],
    aiSessions: { total: 2, active: 1 },
    agentRuns: { total: 1, active: 0, waitingForApproval: 0 },
    projects: { total: 1 }
  };
}

test("module page status is one compact section, deduplicates acquisition notes, and expands capabilities only for runtime evidence (#460)", async () => {
  await withPanel((renderPanel) => {
    const fast = catalogModules.find((module) => module.id === "fast")!;
    const office = catalogModules.find((module) => module.id === "office")!;

    const failed = renderPanel(fast, statusReport("fast", { integration: { endpointStates: endpointStates("unavailable", "connection_refused") } }));
    assert.equal(count(failed, /<section\b/g), 1);
    assert.equal(count(failed, /<h2\b/g), 1);
    assert.equal(count(failed, /取得に失敗しました。起動状態を確認してください。/g), 1);
    assert.equal(count(failed, /<h2[^>]*>運用状態<\/h2>/g), 0);
    assert.match(failed, /<details class="dm-status-subsection dm-capability-details">/);
    assert.doesNotMatch(failed, /<details[^>]*dm-capability-details[^>]*open/);
    assert.equal(count(failed, /<em>実行時<\/em>/g), 0);

    const available = { state: "available", auth: "none" };
    const unavailable = { state: "unavailable", auth: "none", errorCode: "connection_refused", retryable: true };
    const runtime = renderPanel(fast, statusReport("fast", {
      integration: {
        summary: operationalSummary(),
        endpointStates: {
          health: available,
          readiness: available,
          capabilities: unavailable,
          summary: available
        }
      }
    }));
    assert.equal(count(runtime, /<section\b/g), 1);
    assert.equal(count(runtime, /<h2\b/g), 1);
    assert.match(runtime, /<details class="dm-status-subsection dm-capability-details" open="">/);
    assert.match(runtime, /<h3>FAST のセッション状態<\/h3>/);
    assert.ok(runtime.includes("home-summary"));
    assert.ok(!runtime.includes("統合ワークスペース"));
    assert.ok(!runtime.includes("<code>ai-sessions</code>"));
    assert.ok(!runtime.includes("<code>workspace</code>"));

    const library = renderPanel(office, { ...statusReport("office", { state: "unavailable", reason: "no-runtime", version: "0.1.0" }), integration: { endpointStates: endpointStates("not_declared") } } as ModuleStatusReport);
    assert.equal(count(library, /<section\b/g), 1);
    assert.equal(count(library, /<h2\b/g), 1);
    assert.equal(count(library, /このモジュールは対象外です。/g), 0);
    assert.equal(count(library, /独立したプロセスを持たないライブラリ/g), 1);
    assert.doesNotMatch(library, /<dt>ヘルス<\/dt>/);
    assert.doesNotMatch(library, /<dt>運用状態<\/dt>/);
    assert.match(library, /<details class="dm-status-subsection dm-capability-details">/);
  });
});
