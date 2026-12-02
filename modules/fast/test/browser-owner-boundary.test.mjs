import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

import {
  createBrowserSessionManager
} from "../server/browser-session.mjs";

import {
  handleBrowserApiRequest
} from "../server/browser-api.mjs";

import {
  createBrowserAgentTokens,
  handleBrowserAgentRequest
} from "../server/browser-agent.mjs";

import {
  BROWSER_PROTOCOL,
  createBrowserSocketTickets,
  installBrowserWebSocketEndpoint
} from "../server/browser-websocket.mjs";

import {
  createBrowserMcpServer
} from "../cli/browser-mcp.mjs";

const PROJECT = "ownership-regression";
const DEVICES = new Set(["dev-a", "dev-b"]);

function probe(command) {
  if (command === "chromium") {
    return {
      status: 0,
      stdout: "Chromium 140.0"
    };
  }

  if (command === "bwrap") {
    return {
      status: 0,
      stdout: "bubblewrap 0.10.0"
    };
  }

  return {
    status: 127,
    stdout: ""
  };
}

function fakeChromium(calls) {
  const input = new PassThrough();
  const output = new PassThrough();
  const child = new EventEmitter();

  child.stdio = [null, null, null, input, output];
  child.killed = false;

  child.kill = () => {
    if (!child.killed) {
      child.killed = true;
      output.end();
      queueMicrotask(() => child.emit("exit", 0));
    }

    return true;
  };

  const responses = {
    "Target.createTarget": {
      targetId: "T1"
    },
    "Target.getTargets": {
      targetInfos: [
        {
          targetId: "T0",
          type: "page",
          url: "about:blank"
        },
        {
          targetId: "T1",
          type: "page",
          url: "about:blank"
        }
      ]
    },
    "Target.attachToTarget": {
      sessionId: "S1"
    },
    "Page.navigate": {
      frameId: "F1"
    },
    "Page.getNavigationHistory": {
      currentIndex: 0,
      entries: [
        {
          id: 1,
          url: "http://127.0.0.1:3000/"
        }
      ]
    },
    "Page.captureScreenshot": {
      data: Buffer.from("synthetic-image").toString("base64")
    },
    "DOM.getDocument": {
      root: { nodeId: 1 }
    },
    "DOM.getOuterHTML": {
      outerHTML: "<html><body>owner-only</body></html>"
    }
  };

  let buffer = "";

  input.on("data", chunk => {
    buffer += chunk.toString("utf8");

    let boundary;

    while ((boundary = buffer.indexOf("\0")) !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 1);

      const message = JSON.parse(raw);

      calls.push(message.method);

      output.write(
        JSON.stringify({
          id: message.id,
          result: responses[message.method] || {}
        }) + "\0"
      );

      if (message.method === "Browser.close") {
        child.kill();
      }
    }
  });

  return child;
}

async function rejectedUpgrade(url, ticket, origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      url,
      [
        BROWSER_PROTOCOL,
        "devmoter-ticket." + ticket
      ],
      {
        origin,
        handshakeTimeout: 5000
      }
    );

    let settled = false;

    const finish = (error, status) => {
      if (settled) return;

      settled = true;

      if (error) {
        reject(error);
      } else {
        resolve(status);
      }
    };

    ws.on("unexpected-response", (request, response) => {
      const status = response.statusCode;
      response.resume();
      finish(null, status);
      request.destroy();
    });

    ws.on("open", () => {
      finish(null, 101);
      ws.terminate();
    });

    ws.on("error", () => {
      finish(new Error("Unexpected WebSocket transport failure"));
    });
  });
}

function summary(result) {
  assert.notEqual(result.isError, true);
  assert.equal(result.content[0].type, "text");

  return JSON.parse(result.content[0].text);
}

async function mcpCall(mcp, name, args = {}) {
  const response = await mcp.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name,
      arguments: args
    }
  });

  assert.equal(response.jsonrpc, "2.0");
  assert.equal(response.id, 1);
  assert.ok(response.result);

  return response.result;
}

test(
  "#168 agent-owned browser sessions reject foreign REST, WS and MCP principals",
  { timeout: 30000 },
  async t => {
    const directory = await mkdtemp(
      join(tmpdir(), "devmoter-owner-boundary-")
    );

    const calls = [];

    const manager = createBrowserSessionManager({
      configDir: directory,

      resolveProject: async id => {
        assert.equal(id, PROJECT);

        return {
          id,
          name: id,
          path: directory
        };
      },

      getPreview: id => (
        id === PROJECT
          ? {
              projectId: PROJECT,
              host: "127.0.0.1",
              port: 3000,
              token: "synthetic-preview",
              listener: "socket:1"
            }
          : null
      ),

      readPreviewListener: () => "socket:1",

      env: {
        DEVMOTER_BROWSER_AUTOMATION: "1",
        DEVMOTER_SANDBOX: "required",
        PATH: ""
      },

      spawnImpl: () => fakeChromium(calls),
      spawnSyncImpl: probe,

      limits: {
        sweepMs: 0,
        commandTimeoutMs: 1000
      }
    });

    const tokens = createBrowserAgentTokens();
    const tickets = createBrowserSocketTickets();

    let origin;
    let endpoint;

    const server = createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url, origin);

        const agentHandled = await handleBrowserAgentRequest(
          req,
          res,
          url,
          {
            manager,
            tokens,
            decide: () => ({ decision: "allow" })
          }
        );

        if (agentHandled) return;

        const deviceHandled = await handleBrowserApiRequest(
          req,
          res,
          url,
          manager,
          {
            tickets,
            agentTokens: tokens,

            // Synthetic identities for this isolated test server only.
            authenticateDevice: async request => {
              const id = request.headers["x-test-device"];

              return DEVICES.has(id) ? { id } : null;
            }
          }
        );

        if (!deviceHandled) {
          res.writeHead(404).end();
        }
      })().catch(() => {
        if (!res.headersSent) {
          res.writeHead(500);
        }

        res.end();
      });
    });

    t.after(async () => {
      endpoint?.close();

      try {
        await manager.stopAll();
      } finally {
        server.closeAllConnections();

        if (server.listening) {
          await new Promise(resolve => server.close(resolve));
        }

        await rm(directory, {
          recursive: true,
          force: true
        });
      }
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    origin = "http://127.0.0.1:" + server.address().port;

    endpoint = installBrowserWebSocketEndpoint(
      server,
      manager,
      tickets,
      {
        publicOrigin: origin,
        trustedProxies: [],
        isDeviceActive: async id => DEVICES.has(id)
      }
    );

    async function deviceRequest(
      deviceId,
      method,
      path,
      body
    ) {
      const response = await fetch(origin + path, {
        method,
        headers: {
          "x-test-device": deviceId,
          origin,
          ...(body !== undefined
            ? { "content-type": "application/json" }
            : {})
        },
        ...(body !== undefined
          ? { body: JSON.stringify(body) }
          : {}),
        redirect: "error",
        signal: AbortSignal.timeout(5000)
      });

      const raw = await response.text();
      const type = response.headers.get("content-type") || "";

      return {
        status: response.status,
        body: type.includes("application/json")
          ? JSON.parse(raw)
          : null
      };
    }

    function createAgent(runId, deviceId = null) {
      const { token } = tokens.issue({
        projectId: PROJECT,
        capabilities: ["browser.act", "browser.read"],
        runId,
        deviceId
      });

      return createBrowserMcpServer({
        baseUrl: origin,
        token
      });
    }

    const owner = createAgent("run-owner");
    const foreignAgent = createAgent("run-foreign");
    const deviceAgent = createAgent("run-device-b", "dev-b");

    // Positive control: a device-less agent can open its own session.
    const opened = summary(
      await mcpCall(owner, "browser_open")
    );

    assert.ok(opened.session?.id);
    assert.equal(opened.agentDriving, true);

    const sessionId = opened.session.id;
    const path = "/api/browser/sessions/" + sessionId;
    const generation = opened.session.driver.generation;

    const beforeForeignRequests = calls.length;

    for (const deviceId of DEVICES) {
      const status = await deviceRequest(
        deviceId,
        "GET",
        "/api/browser?projectId=" + PROJECT
      );

      assert.equal(status.status, 200);
      assert.equal(status.body.session, null);
      assert.equal(status.body.otherDeviceSession, true);

      const deniedRequests = [
        ["GET", path],
        ["GET", path + "/screenshot"],
        ["POST", path + "/driver", { op: "acquire" }],
        [
          "POST",
          path + "/driver",
          { op: "release", generation }
        ],
        [
          "POST",
          path + "/actions",
          {
            generation,
            action: { type: "reload" }
          }
        ],
        [
          "POST",
          path + "/actions",
          {
            action: { type: "dom" }
          }
        ],
        ["POST", path + "/ticket"],
        ["DELETE", path]
      ];

      for (const [method, target, body] of deniedRequests) {
        const result = await deviceRequest(
          deviceId,
          method,
          target,
          body
        );

        assert.equal(
          result.status,
          403,
          method + " must reject a foreign device"
        );

        assert.equal(result.body.code, "session_forbidden");
      }

      assert.equal(tickets.size, 0);

      // Internal synthetic grant to verify the WS boundary independently
      // of the already-denied public ticket endpoint.
      const { ticket } = tickets.issue({
        sessionId,
        deviceId,
        origin,
        generation
      });

      const wsUrl =
        origin.replace(/^http:/, "ws:") + path + "/socket";

      assert.equal(
        await rejectedUpgrade(wsUrl, ticket, origin),
        403
      );

      assert.equal(tickets.size, 0);
    }

    for (const agent of [foreignAgent, deviceAgent]) {
      const status = summary(
        await mcpCall(agent, "browser_status")
      );

      assert.equal(status.session, null);
      assert.equal(status.otherDeviceSession, true);

      for (const name of [
        "browser_open",
        "browser_screenshot",
        "browser_snapshot",
        "browser_take_control",
        "browser_release_control",
        "browser_reload"
      ]) {
        const result = await mcpCall(agent, name);

        assert.equal(
          result.isError,
          true,
          name + " must reject a foreign agent"
        );
      }

      const closed = summary(
        await mcpCall(agent, "browser_close")
      );

      assert.equal(closed.stopped, false);
    }

    // No denied request may reach Chromium.
    assert.equal(calls.length, beforeForeignRequests);

    // The original owner keeps both access and its driver generation.
    const remaining = summary(
      await mcpCall(owner, "browser_status")
    );

    assert.equal(remaining.session.id, sessionId);
    assert.equal(
      remaining.session.driver.generation,
      generation
    );

    const image = await mcpCall(
      owner,
      "browser_screenshot"
    );

    assert.notEqual(image.isError, true);
    assert.equal(image.content[0].type, "image");

    const closed = summary(
      await mcpCall(owner, "browser_close")
    );

    assert.equal(closed.stopped, true);

    assert.equal(
      summary(await mcpCall(owner, "browser_status")).session,
      null
    );
  }
);
