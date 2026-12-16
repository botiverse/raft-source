// The GA listener (lib/gaIngressListener.ts): a second port serving the same
// app, HTTP and WebSocket upgrades, where requestIngress says `ga`.
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import express from "express";
import { createRequire } from "node:module";
import { Server as SocketIOServer } from "socket.io";
import { createGaIngressListener } from "./gaIngressListener";
import { GA_INGRESS_LOCAL_PORT_ENV, requestIngress } from "./requestIngress";

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { io: clientIo } = requireWeb("socket.io-client");

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  })));
});

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/**
 * Allocate a GA port after the primary server is already bound on `mainPort`
 * (preventing the OS from assigning the just-freed GA port to `mainPort`),
 * and retry if a concurrent test worker claims the probed port before bind.
 */
async function startGaListener(primary: Server, mainPort: number, env: NodeJS.ProcessEnv) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const gaPort = await freePort();
    env[GA_INGRESS_LOCAL_PORT_ENV] = String(gaPort);
    const ga = createGaIngressListener(primary, mainPort, env);
    assert.ok(ga);
    assert.equal(ga.port, gaPort);
    try {
      await listen(ga.server, ga.port);
      return { ga, gaPort };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE" && attempt < 4) continue;
      throw err;
    }
  }
  throw new Error("exhausted attempts to bind a free GA port");
}

function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** An app like server.ts's: Express on the main server, a WebSocket server on its upgrade event. */
async function mainServer(env: NodeJS.ProcessEnv) {
  const app = express();
  app.get("/ingress", (req, res) => {
    res.json({ ingress: requestIngress(req, env).ingress, localPort: req.socket.localPort });
  });
  const server = createServer(app);
  server.keepAliveTimeout = 310_000;
  server.headersTimeout = 320_000;
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/ws") return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ ingress: requestIngress({ ip: req.socket.remoteAddress, headers: req.headers, socket: req.socket }, env).ingress }));
    });
  });
  const seen: string[] = [];
  server.on("request", (req) => seen.push(String(req.url)));
  return { server, seen };
}

test("requests and WebSocket upgrades on the GA port reach the same app, and are ga; the main port stays as it was", async () => {
  const env = {} as NodeJS.ProcessEnv;
  const { server, seen } = await mainServer(env);
  const mainPort = await listen(server);
  const { ga, gaPort } = await startGaListener(server, mainPort, env);
  assert.equal(ga.server.keepAliveTimeout, 310_000, "out-idles the ALB like the main server");
  assert.equal(ga.server.headersTimeout, 320_000);

  assert.deepEqual(JSON.parse((await get(gaPort, "/ingress")).body), { ingress: "ga", localPort: gaPort });
  assert.deepEqual(JSON.parse((await get(mainPort, "/ingress")).body), { ingress: "direct", localPort: mainPort });
  assert.deepEqual(seen, ["/ingress", "/ingress"], "the main server's other request listeners see GA requests too");

  for (const [port, expected] of [[gaPort, "ga"], [mainPort, "direct"]] as const) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const message = await new Promise<string>((resolve, reject) => {
      ws.once("message", (data) => resolve(String(data)));
      ws.once("error", reject);
    });
    ws.close();
    assert.deepEqual(JSON.parse(message), { ingress: expected }, `upgrade on ${port}`);
  }
});

test("Socket.IO attached to the main server serves the GA port too, over polling and WebSocket, and each of its HTTP requests is ga", async () => {
  const env = {} as NodeJS.ProcessEnv;
  const app = express();
  app.get("/health", (_req, res) => res.send("ok"));
  const server = createServer(app);
  // Attached before the GA listener exists, as in server.ts.
  const io = new SocketIOServer(server);
  io.on("connection", (socket) => socket.emit("hello"));
  const engineIngress = new Set<string>();
  const record = (req: IncomingMessage) => {
    if (req.url?.startsWith("/socket.io/")) engineIngress.add(requestIngress({ ip: req.socket.remoteAddress, headers: req.headers, socket: req.socket }, env).ingress);
  };
  server.prependListener("request", record);
  server.prependListener("upgrade", record);
  const mainPort = await listen(server);
  const { gaPort } = await startGaListener(server, mainPort, env);
  try {
    assert.equal((await get(gaPort, "/health")).body, "ok", "the app still answers beside the engine");
    for (const transports of [["polling"], ["websocket"], ["polling", "websocket"]]) {
      const client = clientIo(`http://127.0.0.1:${gaPort}`, { transports, reconnection: false, forceNew: true });
      try {
        await new Promise<void>((resolve, reject) => {
          client.once("hello", () => resolve());
          client.once("connect_error", reject);
        });
      } finally {
        client.close();
      }
    }
    assert.deepEqual([...engineIngress], ["ga"]);
  } finally {
    io.close();
  }
});

test("unset, invalid, or equal to PORT: no GA listener", () => {
  const primary = createServer();
  const warnings: unknown[] = [];
  const log = { warn: (message: unknown) => warnings.push(message) };
  assert.equal(createGaIngressListener(primary, 3001, {} as NodeJS.ProcessEnv, log), null);
  assert.equal(createGaIngressListener(primary, 3001, { [GA_INGRESS_LOCAL_PORT_ENV]: "nope" } as NodeJS.ProcessEnv, log), null);
  assert.equal(createGaIngressListener(primary, 3001, { [GA_INGRESS_LOCAL_PORT_ENV]: "70000" } as NodeJS.ProcessEnv, log), null);
  assert.deepEqual(warnings, []);
  assert.equal(createGaIngressListener(primary, 3001, { [GA_INGRESS_LOCAL_PORT_ENV]: "3001" } as NodeJS.ProcessEnv, log), null);
  assert.equal(warnings.length, 1, "the same port as PORT is refused loudly");
});
