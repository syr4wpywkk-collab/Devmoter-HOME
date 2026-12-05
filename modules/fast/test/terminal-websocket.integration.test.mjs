import { createHomeLifetimes, HOME_SCOPE } from "../server/home-lifetime.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import { Readable } from "node:stream";
import WebSocket from "ws";
import { createTerminalManager } from "../server/terminal.mjs";
import { installTerminalWebSocketEndpoint } from "../server/terminal-websocket.mjs";

const PASSWORD = "websocket-terminal-integration-password";
const ORIGIN = "http://127.0.0.1";
const authorization = `Basic ${Buffer.from(`devmoter:${PASSWORD}`).toString("base64")}`;

function fakePty() {
  const child = new EventEmitter();
  child.onData = listener => child.on("data", listener);
  child.onExit = listener => child.on("exit", listener);
  child.write = data => { child.lastInput = data; };
  child.resize = (cols, rows) => { child.size = { cols, rows }; };
  child.kill = signal => child.emit("exit", { exitCode: null, signal });
  return child;
}

function response() {
  return {
    statusCode: null,
    headers: {},
    body: "",
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers = {}) {
      this.statusCode = status;
      Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])));
    },
    end(body = "") { this.body = String(body); }
  };
}

function request(headers = {}, body = "") {
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  req.headers = { authorization, ...headers };
  return req;
}

function openSocket(url, ticket, origin = `${ORIGIN}:${new URL(url).port}`) {
  return new WebSocket(url, ["devmoter-terminal.v1", ...(ticket ? [`devmoter-ticket.${ticket}`] : [])], {
    headers: { origin }
  });
}

function waitForRejectedSocket(socket) {
  return new Promise(resolve => {
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
    socket.once("error", () => resolve(null));
  });
}

test("WebSocket PTY requires same Origin and a single-use authenticated ticket", async () => {
  const child = fakePty();
  const terminal = createTerminalManager({
    authPassword: PASSWORD,
    resolveProject: async id => ({ id, name: id, path: `/tmp/${id}` }),
    spawnPty: () => child
  });
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const endpoint = installTerminalWebSocketEndpoint(server, terminal, { publicOrigin: origin });

  try {
    const createResponse = response();
    await terminal.create(request({ "x-devmoter-terminal-entry": "explicit" }, JSON.stringify({ projectId: "project" })), createResponse);
    assert.equal(createResponse.statusCode, 201);
    const created = JSON.parse(createResponse.body);
    const id = created.session.id;
    const path = `/api/terminal/sessions/${id}/socket?after=0`;
    const ticketResponse = response();
    await terminal.issueSocketTicket(request({ origin, "x-devmoter-terminal-token": created.token }), ticketResponse, id);
    assert.equal(ticketResponse.statusCode, 201);
    const ticket = JSON.parse(ticketResponse.body).ticket;
    const url = `ws://127.0.0.1:${address.port}${path}`;

    const unauthenticated = await openSocket(url, "", origin);
    assert.equal(await waitForRejectedSocket(unauthenticated), 401);

    const wrongOrigin = await openSocket(url, ticket, "https://attacker.example");
    assert.equal(await waitForRejectedSocket(wrongOrigin), 403);

    const freshTicketResponse = response();
    await terminal.issueSocketTicket(request({ origin, "x-devmoter-terminal-token": created.token }), freshTicketResponse, id);
    const freshTicket = JSON.parse(freshTicketResponse.body).ticket;
    const socket = await openSocket(url, freshTicket, origin);
    await once(socket, "open");
    assert.equal(socket.protocol, "devmoter-terminal.v1");

    const outputPromise = once(socket, "message");
    child.emit("data", "\u001b[32mready\u001b[0m\r\n");
    const [output] = await outputPromise;
    const outputItem = JSON.parse(output.toString("utf8"));
    assert.equal(outputItem.seq, 2);
    assert.equal(typeof outputItem.at, "number");
    assert.equal(outputItem.stream, "stdout");
    assert.equal(outputItem.data, "\u001b[32mready\u001b[0m\r\n");

    socket.send(JSON.stringify({ type: "input", data: "git status\r" }));
    socket.send(JSON.stringify({ type: "resize", cols: 100, rows: 40 }));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(child.lastInput, "git status\r");
    assert.deepEqual(child.size, { cols: 100, rows: 40 });
    const closed = once(socket, "close");
    socket.close();
    await closed;

    const replay = await openSocket(url, freshTicket, origin);
    assert.equal(await waitForRejectedSocket(replay), 403);

    const resetTicketResponse = response();
    await terminal.issueSocketTicket(request({ origin, "x-devmoter-terminal-token": created.token }), resetTicketResponse, id);
    const resetTicket = JSON.parse(resetTicketResponse.body).ticket;
    const resetSocket = await openSocket(`ws://127.0.0.1:${address.port}/api/terminal/sessions/${id}/socket?after=99`, resetTicket, origin);
    const resetMessages = [];
    resetSocket.on("message", data => resetMessages.push(JSON.parse(data.toString("utf8"))));
    await once(resetSocket, "open");
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(resetMessages.map(item => item.seq), [1, 2], "a cursor ahead of the server sequence falls back to full resynchronization");
    const resetClosed = once(resetSocket, "close");
    resetSocket.close();
    await resetClosed;
    // #116: Reconnecting with a fresh ticket syncs rotated/resized dimensions to PTY and rejects out-of-range sizes
    const reconnectTicketResponse = response();
    await terminal.issueSocketTicket(request({ origin, "x-devmoter-terminal-token": created.token }), reconnectTicketResponse, id);
    const reconnectTicket = JSON.parse(reconnectTicketResponse.body).ticket;
    const reconnected = await openSocket(url, reconnectTicket, origin);
    await once(reconnected, "open");
    reconnected.send(JSON.stringify({ type: "resize", cols: 48, rows: 92 }));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(child.size, { cols: 48, rows: 92 });

    const invalidClosed = once(reconnected, "close");
    reconnected.send(JSON.stringify({ type: "resize", cols: 0, rows: 24 }));
    const [closeCode] = await invalidClosed;
    assert.equal(closeCode, 1008);
    assert.deepEqual(child.size, { cols: 48, rows: 92 });
  } finally {
    terminal.shutdown();
    endpoint.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test("disconnect keeps the PTY alive and reconnect replays only missing output for the same session", async () => {
  const children = [];
  const terminal = createTerminalManager({
    authPassword: PASSWORD,
    resolveProject: async id => ({ id, name: id, path: `/tmp/${id}` }),
    spawnPty: () => {
      const child = fakePty();
      children.push(child);
      return child;
    }
  });
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const endpoint = installTerminalWebSocketEndpoint(server, terminal, { publicOrigin: origin });

  try {
    const create = async projectId => {
      const createResponse = response();
      await terminal.create(request({ "x-devmoter-terminal-entry": "explicit" }, JSON.stringify({ projectId })), createResponse);
      assert.equal(createResponse.statusCode, 201);
      return JSON.parse(createResponse.body);
    };
    const issueTicket = async (created, id) => {
      const ticketResponse = response();
      await terminal.issueSocketTicket(request({ origin, "x-devmoter-terminal-token": created.token }), ticketResponse, id);
      assert.equal(ticketResponse.statusCode, 201);
      return JSON.parse(ticketResponse.body).ticket;
    };

    const first = await create("project-one");
    const second = await create("project-two");
    const firstId = first.session.id;
    const firstUrl = `ws://127.0.0.1:${address.port}/api/terminal/sessions/${firstId}/socket`;

    const secondTicket = await issueTicket(second, second.session.id);
    const crossSession = await openSocket(firstUrl, secondTicket, origin);
    assert.equal(await waitForRejectedSocket(crossSession), 403);

    const child = children[0];
    let exited = false;
    child.onExit(() => { exited = true; });
    const initialTicket = await issueTicket(first, firstId);
    const socket = await openSocket(`${firstUrl}?after=0`, initialTicket, origin);
    const systemMessagePromise = once(socket, "message");
    await once(socket, "open");
    const [systemMessage] = await systemMessagePromise;
    assert.equal(JSON.parse(systemMessage.toString("utf8")).seq, 1);

    const beforeMessagePromise = once(socket, "message");
    child.emit("data", "before disconnect\r\n");
    const [beforeMessage] = await beforeMessagePromise;
    const beforeItem = JSON.parse(beforeMessage.toString("utf8"));
    assert.equal(beforeItem.seq, 2);
    assert.equal(beforeItem.data, "before disconnect\r\n");

    const clientClosed = once(socket, "close");
    socket.close();
    await clientClosed;
    assert.equal(exited, false, "closing the browser socket must not kill the existing PTY");
    child.emit("data", "written while disconnected\r\n");

    const reconnectTicket = await issueTicket(first, firstId);
    const reconnected = await openSocket(`${firstUrl}?after=2`, reconnectTicket, origin);
    const replayMessagePromise = once(reconnected, "message");
    await once(reconnected, "open");
    const [replayMessage] = await replayMessagePromise;
    const replayItem = JSON.parse(replayMessage.toString("utf8"));
    assert.equal(replayItem.seq, 3);
    assert.equal(replayItem.data, "written while disconnected\r\n");

    reconnected.send(JSON.stringify({ type: "input", data: "echo still-bound\r" }));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(child.lastInput, "echo still-bound\r");
    assert.equal(exited, false);

    const reconnectedClosed = once(reconnected, "close");
    reconnected.close();
    await reconnectedClosed;
  } finally {
    terminal.shutdown();
    endpoint.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test("HOME revocation terminates only the scoped PTY and its WebSocket", async () => {
  const children=[];
  const terminal=createTerminalManager({authPassword:PASSWORD,resolveProject:async id=>({id,name:id,path:"/tmp/"+id}),spawnPty:()=>{const child=fakePty();children.push(child);return child;}});
  const server=http.createServer();
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+server.address().port;
  const endpoint=installTerminalWebSocketEndpoint(server,terminal,{publicOrigin:origin});
  let live=true;
  const lifetimes=createHomeLifetimes({verify:async()=>live,intervalMs:5});
  const scope=lifetimes.scope({id:"terminal-parent"});
  try {
    const create=async scoped=>{
      const req=request({"x-devmoter-terminal-entry":"explicit"},JSON.stringify({projectId:scoped?"home":"independent"}));
      if(scoped)req[HOME_SCOPE]=scope;
      const res=response();await terminal.create(req,res);assert.equal(res.statusCode,201);
      const value=JSON.parse(res.body);
      const ticketReq=request({origin,"x-devmoter-terminal-token":value.token});
      if(scoped)ticketReq[HOME_SCOPE]=scope;
      const ticketRes=response();await terminal.issueSocketTicket(ticketReq,ticketRes,value.session.id);
      assert.equal(ticketRes.statusCode,201);
      const socket=openSocket("ws://127.0.0.1:"+server.address().port+"/api/terminal/sessions/"+value.session.id+"/socket",JSON.parse(ticketRes.body).ticket,origin);
      await once(socket,"open");return socket;
    };
    const independent=await create(false), scoped=await create(true);
    let exits=0,independentExits=0;
    children[0].on("exit",()=>independentExits++);
    children[1].on("exit",()=>exits++);
    const closed=once(scoped,"close");live=false;await closed;
    for(let i=0;i<100&&!exits;i++)await new Promise(r=>setTimeout(r,5));
    assert.equal(exits,1);assert.equal(independentExits,0);
    assert.equal(independent.readyState,WebSocket.OPEN);
    independent.close();
  } finally {lifetimes.close();terminal.shutdown();endpoint.close();server.close();}
});
