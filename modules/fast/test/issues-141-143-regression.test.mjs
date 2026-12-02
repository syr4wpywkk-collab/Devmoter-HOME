import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript-legacy";
import { JSDOM } from "jsdom";
import * as deviceGate from "../src/device-gate.mjs";
import * as i18n from "../src/i18n-core.mjs";
import * as sheetHeader from "../src/sheet-header.mjs";

const source = path =>
  readFile(new URL("../src/" + path, import.meta.url), "utf8");

const missionSource = await source("mission-control.ts");

const missionCode = ts.transpileModule(missionSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS
  }
}).outputText;

const settle = () =>
  new Promise(resolve => setImmediate(resolve));

const japaneseI18n = {
  ...i18n,
  t: (key, params) => i18n.translate("ja", key, params),
  translateServerMessage: message =>
    i18n.translateServerMessage(message, "ja"),
  formatNumber: (value, options) =>
    i18n.formatNumber(value, options, "ja"),
  formatTime: (value, options) =>
    i18n.formatTime(value, options, "ja")
};

function jsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body
  };
}

function mountMission(t, initialStatus = 200) {
  const dom = new JSDOM(
    "<!doctype html><body></body>",
    {
      url: "http://localhost/",
      pretendToBeVisual: true
    }
  );

  const { window } = dom;
  const requests = [];
  const intervals = new Map();
  let nextInterval = 0;
  let agentStatus = initialStatus;

  t.after(() => window.close());

  window.setInterval = (callback, delay) => {
    const id = ++nextInterval;
    intervals.set(id, { callback, delay });
    return id;
  };

  window.clearInterval = id => intervals.delete(id);

  const exports = {};

  vm.runInNewContext(missionCode, {
    exports,
    require(name) {
      switch (name) {
        case "./mission-control.css":
          return {};
        case "./device-gate.mjs":
          return deviceGate;
        case "./i18n":
          return japaneseI18n;
        case "./sheet-header.mjs":
          return sheetHeader;
        default:
          throw new Error(`Unexpected import: ${name}`);
      }
    },
    window,
    document: window.document,
    CustomEvent: window.CustomEvent,
    AbortController: window.AbortController,
    Error,
    Date,
    fetch: async (path, init) => {
      requests.push({
        path,
        method: init.method
      });

      switch (path) {
        case "/api/agent-runs":
          return agentStatus === 200
            ? jsonResponse(200, { runs: [], fleets: [] })
            : jsonResponse(agentStatus, {
                error: "Trusted device required"
              });

        case "/api/automation/sessions":
          return jsonResponse(200, { sessions: [] });

        case "/api/host":
          return jsonResponse(200, {
            host: {},
            capabilities: {}
          });

        case "/api/projects":
          return jsonResponse(200, { projects: [] });

        default:
          throw new Error(`Unexpected request: ${path}`);
      }
    }
  });

  exports.mountMissionControl();

  return {
    window,
    document: window.document,
    requests,
    intervals,

    open() {
      window.dispatchEvent(
        new window.CustomEvent("devmoter:open-mission-control")
      );
    },

    close() {
      window.dispatchEvent(
        new window.CustomEvent("devmoter:close-mission-control")
      );
    },

    setStatus(status) {
      agentStatus = status;
    },

    register() {
      agentStatus = 200;
      window.dispatchEvent(
        new window.CustomEvent("devmoter:device-trust-changed", {
          detail: { trusted: true }
        })
      );
    },

    tick() {
      for (const { callback } of [...intervals.values()]) {
        callback();
      }
    },

    count(path) {
      return requests.filter(request => request.path === path).length;
    }
  };
}

for (const status of [401, 403]) {
  test(`Mission Control pauses agent polling after HTTP ${status}`, async t => {
    const app = mountMission(t, status);

    app.open();

    await settle();

    assert.equal(app.count("/api/agent-runs"), 1);

    assert.ok(
      app.document.querySelector(
        "[data-mission-agents] [data-device-gate]"
      )
    );

    assert.equal(app.intervals.size, 1);
    assert.equal(
      [...app.intervals.values()][0].delay,
      10_000
    );

    for (let i = 0; i < 3; i += 1) {
      app.tick();
      await settle();
    }

    assert.equal(
      app.count("/api/agent-runs"),
      1,
      "Rejected agent requests must not be repeated by polling"
    );

    assert.equal(app.count("/api/projects"), 4);
    assert.equal(app.count("/api/host"), 4);
    assert.equal(app.count("/api/automation/sessions"), 4);

    app.register();

    await settle();

    assert.equal(app.count("/api/agent-runs"), 2);

    assert.equal(
      app.document.querySelector(
        "[data-mission-agents] [data-device-gate]"
      ),
      null
    );

    app.tick();

    await settle();

    assert.equal(app.count("/api/agent-runs"), 3);

    assert.ok(
      app.requests.every(request => request.method === "GET")
    );

    app.close();

    assert.equal(app.intervals.size, 0);
  });
}

test("Mission Control allows a manual retry after registration in another tab", async t => {
  const app = mountMission(t, 401);

  app.open();

  await settle();

  assert.equal(app.count("/api/agent-runs"), 1);

  app.setStatus(200);

  app.document.querySelector("[data-mission-refresh]").click();

  await settle();

  assert.equal(app.count("/api/agent-runs"), 2);

  assert.equal(
    app.document.querySelector(
      "[data-mission-agents] [data-device-gate]"
    ),
    null
  );
});

test("health checks do not eagerly instantiate both chat backends", async () => {
  const main = await source("main.ts");

  assert.match(
    main,
    /const openCodeSurface = createLazySurface\(async \(\) => \{/
  );

  assert.match(
    main,
    /const codexSurface = createLazySurface\(async \(\) => \{/
  );

  assert.match(
    main,
    /openCodeSurface\.current\(\)\?\.setOnline\(online\)/
  );

  assert.match(
    main,
    /codexSurface\.current\(\)\?\.setOnline\(online, notice, code\)/
  );
});

test("Japanese Office library heading cannot shrink beside its action buttons", async () => {
  const [css, office] = await Promise.all([
    source("office.css"),
    source("office.ts")
  ]);

  assert.match(
    css,
    /\.office-section-head\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;/
  );

  assert.match(
    css,
    /\.office-section-head h2\s*\{[^}]*flex:\s*1\s+0\s+100%;/
  );

  assert.ok(
    office.includes(
      '<div class="office-section-head"><h2>${esc(t("office.tab.list"))}</h2>'
    )
  );

  assert.equal(
    i18n.translate("ja", "office.tab.list"),
    "文書"
  );
});

test("Japanese Mission Control renders both project headings in Japanese", t => {
  const app = mountMission(t);

  const projectHeader = app.document
    .querySelector('[data-open-app="projects"]')
    .closest("header")
    .querySelector("h2");

  const projectKpi = app.document
    .querySelector("[data-kpi-projects]")
    .closest("article")
    .querySelector("small");

  assert.equal(
    projectHeader.textContent,
    "プロジェクト"
  );

  assert.equal(
    projectKpi.textContent,
    "オンラインのプロジェクト"
  );

  assert.doesNotMatch(
    projectHeader.textContent + projectKpi.textContent,
    /Project/i
  );
});

test("project heading keys remain available across all four locales", () => {
  for (const language of ["en", "ja", "zh-Hans", "zh-Hant"]) {
    const dictionary = i18n.DICTIONARIES[language];

    assert.ok(dictionary);
    assert.ok(dictionary["mission.panel.projects"]);
    assert.ok(dictionary["mission.kpi.projectsOnline"]);
    assert.ok(dictionary["office.tab.list"]);
  }
});
