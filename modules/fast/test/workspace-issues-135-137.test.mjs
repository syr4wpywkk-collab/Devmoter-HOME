import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import ts from "typescript-legacy";

import * as i18n from "../src/i18n-core.mjs";
import * as deviceGate from "../src/device-gate.mjs";
import * as sheetHeader from "../src/sheet-header.mjs";
import * as automationView from "../src/automation-view.mjs";
import * as fetchTimeout from "../src/fetch-with-timeout.mjs";
import * as featureFlags from "../src/feature-flags.mjs";

const PROJECT_ID = "12345678-1234-4234-8234-123456789abc";
const MISSING_PROJECT_ID = "87654321-4321-4321-8321-cba987654321";
const PATH_ONLY_PROJECT_ID = "abcdef12-1234-4234-8234-abcdef123456";

function source(path) {
  return readFile(new URL(`../src/${path}`, import.meta.url), "utf8");
}

function jsonResponse(payload = {}, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    }
  };
}

async function waitFor(predicate, message = "UI did not settle") {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;

    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.ok(predicate(), message);
}

function createDocument() {
  return new JSDOM(
    "<!doctype html><html><body><main id='app'></main></body></html>",
    {
      url: "http://localhost:8787/",
      pretendToBeVisual: true
    }
  );
}

async function loadUi(path, dom, fetcher) {
  const { window } = dom;
  const code = await source(path);

  const compiled = ts.transpileModule(code, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS
    }
  }).outputText;

  const imports = {
    "./i18n": i18n,
    "./device-gate.mjs": deviceGate,
    "./sheet-header.mjs": sheetHeader,
    "./automation-view.mjs": automationView,
    "./fetch-with-timeout.mjs": fetchTimeout,
    "./feature-flags.mjs": featureFlags
  };

  const module = { exports: {} };

  const require = name => {
    if (name.endsWith(".css")) return {};

    if (Object.hasOwn(imports, name)) {
      return imports[name];
    }

    throw new Error(`Unexpected test import: ${name}`);
  };

  const fetch = fetcher || (async path => {
    throw new Error(`Unexpected request: ${path}`);
  });

  window.fetch = fetch;

  vm.runInNewContext(
    compiled,
    {
      module,
      exports: module.exports,
      require,
      window,
      document: window.document,
      navigator: window.navigator,
      location: window.location,
      history: window.history,
      localStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      HTMLElement: window.HTMLElement,
      HTMLButtonElement: window.HTMLButtonElement,
      Node: window.Node,
      CustomEvent: window.CustomEvent,
      Event: window.Event,
      URL,
      URLSearchParams,
      Headers,
      AbortController,
      fetch,
      crypto: globalThis.crypto,
      atob: globalThis.atob,
      btoa: globalThis.btoa,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      requestAnimationFrame:
        window.requestAnimationFrame.bind(window),
      cancelAnimationFrame:
        window.cancelAnimationFrame.bind(window),
      console
    },
    {
      filename: path
    }
  );

  return module.exports;
}

function missionPayloads() {
  return {
    "/api/agent-runs": {
      runs: [],
      fleets: []
    },
    "/api/automation/sessions": {
      sessions: [
        {
          id: "session-known",
          backend: "opencode",
          agent: "build",
          title: "Known project session",
          status: "idle",
          projectId: PROJECT_ID
        },
        {
          id: "session-missing",
          backend: "opencode",
          title: "Missing project session",
          status: "unknown",
          projectId: MISSING_PROJECT_ID
        },
        {
          id: "session-path-only",
          backend: "codex",
          title: "Path-only project session",
          status: "completed",
          projectId: PATH_ONLY_PROJECT_ID
        }
      ]
    },
    "/api/projects": {
      projects: [
        {
          id: PROJECT_ID,
          name: "DevMoter HOME",
          path: "/workspace/Devmoter-HOME",
          available: true
        },
        {
          id: PATH_ONLY_PROJECT_ID,
          name: "",
          path: "/workspace/path-only-project",
          available: true
        }
      ]
    },
    "/api/host": {
      host: {
        platform: "linux",
        runtime: "native",
        architecture: "arm64"
      },
      capabilities: {
        terminal: {
          state: "available",
          reason: null
        },
        processes: {
          state: "unavailable",
          reason: "not_implemented"
        }
      }
    }
  };
}

function remotePayloads() {
  return {
    "/api/control/hosts/status": {
      hosts: []
    },
    "/api/control/schedules": {
      schedules: []
    },
    "/api/control/triggers": {
      triggers: []
    },
    "/api/control/runs": {
      runs: []
    },
    "/api/projects": {
      projects: []
    },
    "/api/auth/passkey/status": {
      enabled: false,
      authenticated: false,
      canRegister: false
    }
  };
}

function createFetcher(payloads, requests) {
  return async (path, init = {}) => {
    const method = String(init.method || "GET").toUpperCase();

    requests.push({
      path: String(path),
      method
    });

    assert.equal(
      method,
      "GET",
      "Opening a workspace screen must not perform writes"
    );

    if (!Object.hasOwn(payloads, String(path))) {
      throw new Error(`Unexpected request: ${path}`);
    }

    return jsonResponse(payloads[String(path)]);
  };
}

// Issue #135: the existing drawer implementation resolves project names
// without showing raw UUIDs while the lookup is pending.

test("#135: workspace drawer shows a fallback before resolving the UUID to a project name", async () => {
  const dom = createDocument();
  const { window } = dom;

  i18n.setLanguage("en", { persist: false });

  window.localStorage.setItem(
    "opencode-pocket-project",
    PROJECT_ID
  );

  let resolveName;

  const pendingName = new Promise(resolve => {
    resolveName = resolve;
  });

  let navigator;

  try {
    const { mountTaskFirstWorkspace } = await loadUi(
      "unified-workspace-nav.ts",
      dom
    );

    navigator = mountTaskFirstWorkspace({
      initialSurface: "api",
      initialBackend: "api",
      switchBackend() {},
      openHome() {},
      openTasks() {},
      openReview() {},
      openTools() {},
      openTerminal() {},
      openBrowser() {},
      resolveProjectName(id) {
        assert.equal(id, PROJECT_ID);
        return pendingName;
      }
    });

    const root = window.document.querySelector(
      "#dmTaskFirstWorkspace"
    );

    assert.ok(root);

    root.querySelector(
      "[data-workspace-menu-button]"
    ).click();

    const label = root.querySelector(
      "[data-workspace-project]"
    );

    assert.ok(label);

    assert.equal(
      label.textContent,
      i18n.translate("en", "nav.workspaceFallback")
    );

    assert.ok(!label.textContent.includes(PROJECT_ID));

    resolveName("DevMoter HOME");

    await waitFor(
      () => label.textContent === "DevMoter HOME",
      "The resolved project name should replace the fallback"
    );

    assert.equal(
      window.localStorage.getItem("opencode-pocket-project"),
      PROJECT_ID,
      "Resolving a display name must not change project identity"
    );
  } finally {
    navigator?.destroy?.();
    window.close();
  }
});

test("#135: Mission Control displays names, preserves unknown states and explains unavailable host capabilities", async () => {
  const dom = createDocument();
  const { window } = dom;
  const requests = [];

  i18n.setLanguage("en", { persist: false });

  try {
    const { mountMissionControl } = await loadUi(
      "mission-control.ts",
      dom,
      createFetcher(missionPayloads(), requests)
    );

    mountMissionControl();

    window.dispatchEvent(
      new window.CustomEvent("devmoter:open-mission-control")
    );

    const doc = window.document;

    await waitFor(
      () => doc.querySelectorAll(
        "[data-mission-sessions] .dm-mission-row"
      ).length === 3
    );

    const sessions = doc.querySelector(
      "[data-mission-sessions]"
    );

    const projects = doc.querySelector(
      "[data-mission-projects]"
    );

    assert.ok(sessions.textContent.includes("DevMoter HOME"));
    assert.ok(sessions.textContent.includes("path-only-project"));

    assert.ok(
      sessions.textContent.includes(
        i18n.translate("en", "mission.unnamedProject")
      )
    );

    for (const id of [
      PROJECT_ID,
      MISSING_PROJECT_ID,
      PATH_ONLY_PROJECT_ID
    ]) {
      assert.ok(
        !sessions.textContent.includes(id),
        `Session labels must not expose ${id}`
      );

      assert.ok(
        !projects.textContent.includes(id),
        `Project labels must not expose ${id}`
      );
    }

    const rows = sessions.querySelectorAll(".dm-mission-row");

    const knownMeta = rows[0].querySelector(
      ".dm-mission-row-meta"
    );

    const missingMeta = rows[1].querySelector(
      ".dm-mission-row-meta"
    );

    assert.equal(knownMeta.title, PROJECT_ID);
    assert.equal(missingMeta.title, MISSING_PROJECT_ID);

    const idleBadge = rows[0].querySelector(
      ".dm-mission-status"
    );

    assert.equal(idleBadge.dataset.state, "idle");

    assert.equal(
      idleBadge.textContent,
      i18n.translate("en", "sessionControl.status.idle")
    );

    assert.equal(
      rows[1].querySelector(".dm-mission-status").dataset.state,
      "unknown",
      "An unknown session must not be fabricated as idle"
    );

    const restriction = doc.querySelector(
      '[data-mission-capability-reason="processes"]'
    );

    assert.ok(restriction);
    assert.ok(restriction.textContent.includes("not implemented"));

    assert.equal(
      restriction.querySelector(".dm-mission-status").dataset.state,
      "unavailable"
    );

    assert.ok(
      doc.querySelector(
        '[data-mission-host] .dm-mission-status[data-state="degraded"]'
      )
    );

    assert.ok(requests.length >= 4);

    assert.ok(
      requests.every(request => request.method === "GET")
    );
  } finally {
    window.dispatchEvent(
      new window.CustomEvent("devmoter:close-mission-control")
    );

    window.close();
  }
});

test("#135: failure to load the project registry never reveals the session project UUID", async () => {
  const dom = createDocument();
  const { window } = dom;
  const payloads = missionPayloads();

  i18n.setLanguage("en", { persist: false });

  try {
    const { mountMissionControl } = await loadUi(
      "mission-control.ts",
      dom,
      async (path, init = {}) => {
        assert.equal(init.method, "GET");

        if (path === "/api/projects") {
          return jsonResponse(
            { error: "Project registry unavailable" },
            503
          );
        }

        if (!Object.hasOwn(payloads, path)) {
          throw new Error(`Unexpected request: ${path}`);
        }

        return jsonResponse(payloads[path]);
      }
    );

    mountMissionControl();

    window.dispatchEvent(
      new window.CustomEvent("devmoter:open-mission-control")
    );

    const sessions = window.document.querySelector(
      "[data-mission-sessions]"
    );

    await waitFor(
      () => sessions.querySelectorAll(".dm-mission-row").length === 3
    );

    assert.ok(
      sessions.textContent.includes(
        i18n.translate("en", "mission.notLoaded")
      )
    );

    assert.ok(!sessions.textContent.includes(PROJECT_ID));
    assert.ok(!sessions.textContent.includes(MISSING_PROJECT_ID));
    assert.ok(!sessions.textContent.includes(PATH_ONLY_PROJECT_ID));
  } finally {
    window.dispatchEvent(
      new window.CustomEvent("devmoter:close-mission-control")
    );

    window.close();
  }
});

// Issue #136: all supported workspace device-auth gates retain the
// same primary state and use the existing explicit registration route.

test("#136: device-bound workspace surfaces share the registration component", async () => {
  const files = [
    "knowledge.ts",
    "control-center.ts",
    "prompt-templates.ts",
    "agent-console.ts",
    "mission-control.ts"
  ];

  for (const file of files) {
    const code = await source(file);

    assert.match(
      code,
      /from "\.\/device-gate\.mjs"/,
      `${file} must import the shared device gate`
    );

    assert.match(
      code,
      /createDeviceGate\(document,/,
      `${file} must use the shared device gate`
    );
  }
});

test("#136: full and compact device gates identify the same state and open the same registration page", () => {
  const dom = createDocument();
  const { window } = dom;
  const doc = window.document;
  const events = [];

  i18n.setLanguage("en", { persist: false });

  window.addEventListener(
    "devmoter:open-settings",
    event => events.push(event.detail.page)
  );

  try {
    const error = deviceGate.responseError(
      401,
      "Trusted device token required"
    );

    assert.ok(deviceGate.isDeviceAuthError(error));

    const full = deviceGate.createDeviceGate(doc, {
      error
    });

    const compact = deviceGate.createDeviceGate(doc, {
      compact: true,
      error
    });

    doc.body.append(full, compact);

    const expectedTitle = i18n.translate(
      "en",
      "deviceGate.unregisteredTitle"
    );

    assert.equal(
      full.querySelector("strong").textContent,
      expectedTitle
    );

    assert.equal(
      compact.querySelector("[data-device-gate-cause]").textContent,
      expectedTitle
    );

    for (const gate of [full, compact]) {
      assert.equal(gate.getAttribute("role"), "status");

      assert.ok(
        !gate.textContent.includes("Trusted device token required")
      );

      const register = gate.querySelector(
        "[data-device-gate-register]"
      );

      assert.ok(register);
      assert.equal(register.type, "button");
      assert.equal(register.disabled, false);
    }

    assert.deepEqual(
      events,
      [],
      "Rendering a gate must not open registration automatically"
    );

    full.querySelector("[data-device-gate-register]").click();
    compact.querySelector("[data-device-gate-register]").click();

    assert.deepEqual(events, ["devices", "devices"]);

    assert.equal(
      deviceGate.isDeviceAuthError(
        deviceGate.responseError(401, "Owner session required")
      ),
      false,
      "An owner authentication failure is not device registration"
    );

    assert.equal(
      deviceGate.isDeviceAuthError(
        deviceGate.responseError(500, "Trusted device state unavailable")
      ),
      false,
      "A server failure is not device registration"
    );
  } finally {
    window.close();
  }
});

// Issue #137: existing Automation empty states and creation routes
// remain usable, while Passkeys belongs to the Security destination.

test("#137: empty Automation displays empty states and creation forms without issuing writes", async () => {
  const dom = createDocument();
  const { window } = dom;
  const requests = [];

  i18n.setLanguage("en", { persist: false });

  let app;

  try {
    const { mountRemoteControlCenter } = await loadUi(
      "remote-control.ts",
      dom,
      createFetcher(remotePayloads(), requests)
    );

    app = mountRemoteControlCenter();

    await app.open();

    const doc = window.document;

    doc.querySelector('[data-tab="automation"]').click();

    const body = doc.querySelector(".dm-control-body");

    await waitFor(
      () => body.querySelectorAll(":scope > details").length === 3
    );

    const [schedules, triggers, autopilot] =
      body.querySelectorAll(":scope > details");

    for (const section of [
      schedules,
      triggers,
      autopilot
    ]) {
      assert.equal(section.open, true);

      const createForm = section.querySelector(
        "details.dm-collapsible"
      );

      assert.ok(createForm);
      assert.ok(createForm.querySelector("summary"));
      assert.ok(createForm.querySelector("form"));

      assert.equal(
        createForm.open,
        false,
        "Creation requires an explicit user action"
      );

      assert.ok(
        createForm.querySelector('button[type="submit"]')
      );
    }

    assert.equal(
      schedules.querySelector(".dm-empty").textContent,
      i18n.translate("en", "remote.automation.noSchedules")
    );

    assert.equal(
      triggers.querySelector(".dm-empty").textContent,
      i18n.translate("en", "remote.automation.noTriggers")
    );

    assert.equal(
      autopilot.querySelector(".dm-empty").textContent,
      i18n.translate("en", "remote.automation.noRuns")
    );

    assert.ok(
      requests.every(request => request.method === "GET")
    );

    assert.ok(
      !requests.some(
        request => request.path.startsWith("/api/auth/passkey/")
      )
    );
  } finally {
    app?.close(false);
    window.close();
  }
});

test("#137: schedule history alone does not hide the Autopilot creation route", async () => {
  const dom = createDocument();
  const { window } = dom;
  const requests = [];
  const payloads = remotePayloads();

  payloads["/api/control/runs"] = {
    runs: [
      {
        id: "schedule-run-1",
        kind: "schedule",
        status: "completed",
        backend: "codex",
        summary: ""
      }
    ]
  };

  i18n.setLanguage("en", { persist: false });

  let app;

  try {
    const { mountRemoteControlCenter } = await loadUi(
      "remote-control.ts",
      dom,
      createFetcher(payloads, requests)
    );

    app = mountRemoteControlCenter();

    await app.open();

    window.document.querySelector(
      '[data-tab="automation"]'
    ).click();

    const body = window.document.querySelector(
      ".dm-control-body"
    );

    await waitFor(
      () => body.querySelectorAll(":scope > details").length === 3
    );

    const autopilot = body.querySelectorAll(
      ":scope > details"
    )[2];

    assert.equal(
      autopilot.open,
      true,
      "Non-Autopilot history must not hide the creation entry"
    );

    assert.ok(
      autopilot.querySelector(
        "details.dm-collapsible summary"
      )
    );
  } finally {
    app?.close(false);
    window.close();
  }
});

test("#137: Passkeys is hidden from Automation but remains available through the Settings launcher", async () => {
  const dom = createDocument();
  const { window } = dom;
  const requests = [];

  i18n.setLanguage("en", { persist: false });

  let app;

  try {
    const { mountRemoteControlCenter } = await loadUi(
      "remote-control.ts",
      dom,
      createFetcher(remotePayloads(), requests)
    );

    app = mountRemoteControlCenter();

    await app.open();

    const doc = window.document;
    const tabList = doc.querySelector(".dm-control-tabs");

    const passkeysLauncher = tabList.querySelector(
      '[data-tab="passkeys"]'
    );

    assert.ok(passkeysLauncher);
    assert.equal(passkeysLauncher.hidden, true);

    assert.deepEqual(
      Array.from(
        tabList.querySelectorAll('[role="tab"]')
      ).map(node => node.dataset.tab),
      ["hosts", "automation"]
    );

    doc.querySelector('[data-tab="automation"]').click();

    await waitFor(
      () => doc.querySelectorAll(
        ".dm-control-body > details"
      ).length === 3
    );

    assert.equal(tabList.hidden, false);

    assert.ok(
      !requests.some(
        request => request.path === "/api/auth/passkey/status"
      )
    );

    // The current Settings implementation clicks this launcher
    // after opening the remote-control sheet.
    passkeysLauncher.click();

    await waitFor(
      () => Boolean(doc.querySelector(".dm-passkey-card"))
    );

    assert.equal(tabList.hidden, true);
    assert.equal(tabList.style.display, "none");

    assert.equal(
      doc.querySelector("#dmControlTitle").textContent,
      i18n.translate("en", "remote.tabs.passkeys")
    );

    assert.ok(
      requests.some(
        request => request.path === "/api/auth/passkey/status"
      )
    );

    app.close(false);

    const requestCount = requests.length;

    await app.open();

    assert.equal(tabList.hidden, false);

    assert.equal(
      doc.querySelector("#dmControlTitle").textContent,
      i18n.translate("en", "remote.tabs.hosts")
    );

    assert.equal(
      doc.querySelector(".dm-passkey-card"),
      null
    );

    assert.ok(
      !requests.slice(requestCount).some(
        request => request.path.startsWith("/api/auth/passkey/")
      )
    );
  } finally {
    app?.close(false);
    window.close();
  }
});

test("#137: the Settings Security section retains its existing Passkeys destination", async () => {
  const settings = await source("settings.ts");

  const start = settings.indexOf(
    'section(t("settings.root.sectionSecurity")'
  );

  const end = settings.indexOf(
    'section(t("settings.root.sectionRemote")',
    start
  );

  assert.ok(start >= 0);
  assert.ok(end > start);

  const securitySection = settings.slice(start, end);

  assert.match(
    securitySection,
    /action: "open:passkeys"/
  );

  assert.match(
    settings,
    /passkeys:\s*controlTab\("passkeys"\)/
  );
});

test("#137: closing the remote sheet prevents a pending Passkeys response from repainting it", async () => {
  const dom = createDocument();
  const { window } = dom;
  const requests = [];
  const payloads = remotePayloads();

  let resolvePasskeys;

  const pendingPasskeys = new Promise(resolve => {
    resolvePasskeys = resolve;
  });

  i18n.setLanguage("en", { persist: false });

  let app;

  try {
    const { mountRemoteControlCenter } = await loadUi(
      "remote-control.ts",
      dom,
      async (path, init = {}) => {
        const method = String(
          init.method || "GET"
        ).toUpperCase();

        assert.equal(method, "GET");
        requests.push(path);

        if (path === "/api/auth/passkey/status") {
          return pendingPasskeys;
        }

        if (!Object.hasOwn(payloads, path)) {
          throw new Error(`Unexpected request: ${path}`);
        }

        return jsonResponse(payloads[path]);
      }
    );

    app = mountRemoteControlCenter();

    await app.open();

    const doc = window.document;

    doc.querySelector('[data-tab="passkeys"]').click();

    await waitFor(
      () => requests.includes("/api/auth/passkey/status")
    );

    app.close(false);

    await app.open();

    resolvePasskeys(
      jsonResponse({
        enabled: false,
        authenticated: false,
        canRegister: false
      })
    );

    // Allow the stale response and its promise continuations to settle.
    for (let turn = 0; turn < 8; turn += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    assert.equal(
      doc.querySelector(".dm-passkey-card"),
      null
    );

    assert.equal(
      doc.querySelector(".dm-control-tabs").hidden,
      false
    );

    assert.equal(
      doc.querySelector("#dmControlTitle").textContent,
      i18n.translate("en", "remote.tabs.hosts")
    );
  } finally {
    app?.close(false);

    resolvePasskeys?.(
      jsonResponse({
        enabled: false,
        authenticated: false,
        canRegister: false
      })
    );

    window.close();
  }
});
