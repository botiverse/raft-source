/**
 * Single authoritative HTTP Upgrade dispatcher for Raft's `http.Server` (#wg-live:#67).
 *
 * Why this exists:
 * - Node's `http.Server` emits `"upgrade"` to every registered listener without routing.
 * - Previously Socket.IO, `/daemon/connect`, and `/api/voice/live/v1/stream` each attached
 *   independent listeners, and Engine.IO's default `destroyUpgradeTimeout` (1,000 ms) killed
 *   non-`/socket.io/` upgrades whose async pre-upgrade checks took longer than 1 s.
 * - Instead of stacking cross-path timers, Socket.IO runs with `destroyUpgrade: false`, this
 *   router owns the single `"upgrade"` listener on `server` (shared with `gaIngressListener.ts`
 *   via `primary.emit("upgrade", ...)`), dispatches each known path to its sole owner, and
 *   immediately rejects unrecognized or malformed upgrade paths with `404` / `400`.
 * - Each async upgrade path enforces its own pre-upgrade handshake timeout internally.
 */
import type http from "node:http";
import type { Duplex } from "node:stream";
import { VOICE_LIVE_STREAM_PATH } from "../services/voiceLive/config";

export type HttpUpgradeHandler = (
  request: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
) => void;

export interface HttpUpgradeRoute {
  name: string;
  match: (pathname: string, rawUrl: string) => boolean;
  handle: HttpUpgradeHandler;
}

export const SOCKET_IO_UPGRADE_PREFIX = "/socket.io/";
export const MACHINE_WS_UPGRADE_PATH = "/daemon/connect";

function writeImmediateHttpUpgradeRejection(socket: Duplex, status: 400 | 404, reason: string): void {
  if (socket.destroyed || !socket.writable) {
    if (!socket.destroyed) socket.destroy();
    return;
  }
  try {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

/**
 * Run `setup()` (e.g. `setupSocket(server, cors)`) and detach every `"upgrade"` listener
 * that it registered on `server` so the returned listener(s) can be mounted exclusively
 * inside `attachHttpUpgradeRouter`.
 */
export function captureServerUpgradeListeners<T>(
  server: http.Server,
  setup: () => T,
): { result: T; upgradeListeners: HttpUpgradeHandler[] } {
  const before = new Set(server.listeners("upgrade"));
  const result = setup();
  const added: HttpUpgradeHandler[] = [];
  for (const listener of server.listeners("upgrade")) {
    if (!before.has(listener)) {
      server.removeListener("upgrade", listener as (...args: unknown[]) => void);
      added.push(listener as HttpUpgradeHandler);
    }
  }
  return { result, upgradeListeners: added };
}

/**
 * Install the single authoritative `"upgrade"` listener on `server`.
 * Dispatches to the first matching route; unrecognized paths immediately receive `404 Not Found`
 * and malformed URLs immediately receive `400 Bad Request`.
 */
export function attachHttpUpgradeRouter(
  server: http.Server,
  routes: readonly HttpUpgradeRoute[],
): () => void {
  const onUpgrade = (request: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on("error", () => {
      // Prevent EPIPE/ECONNRESET on aborted pre-upgrade sockets from crashing the process.
    });

    const rawUrl = typeof request.url === "string" ? request.url : "";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
      writeImmediateHttpUpgradeRejection(socket, 400, "Bad Request");
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(rawUrl, "http://localhost").pathname;
    } catch {
      writeImmediateHttpUpgradeRejection(socket, 400, "Bad Request");
      return;
    }

    for (const route of routes) {
      if (route.match(pathname, rawUrl)) {
        route.handle(request, socket, head);
        return;
      }
    }

    writeImmediateHttpUpgradeRejection(socket, 404, "Not Found");
  };

  server.on("upgrade", onUpgrade);
  return () => {
    server.removeListener("upgrade", onUpgrade);
  };
}

export interface ServerUpgradeRouterHandlers {
  socketIoListeners: readonly HttpUpgradeHandler[];
  machineHandler: HttpUpgradeHandler;
  voiceLiveHandler: HttpUpgradeHandler;
}

/**
 * Mount Raft's canonical WebSocket upgrade route table onto `server`:
 * - `/socket.io/*` -> Socket.IO (Engine.IO with `destroyUpgrade: false`)
 * - `/daemon/connect` -> Machine/Computer WebSocket (`routes/daemon.ts`)
 * - `/api/voice/live/v1/stream` -> Raft-internal voice dictation (`routes/voiceLive.ts`)
 * - Anything else -> immediate `404 Not Found` + close
 */
export function mountServerUpgradeRouter(
  server: http.Server,
  handlers: ServerUpgradeRouterHandlers,
): () => void {
  const routes: HttpUpgradeRoute[] = [
    {
      name: "socketio",
      match: (_pathname, rawUrl) => rawUrl.startsWith(SOCKET_IO_UPGRADE_PREFIX),
      handle: (request, socket, head) => {
        if (handlers.socketIoListeners.length === 0) {
          writeImmediateHttpUpgradeRejection(socket, 404, "Not Found");
          return;
        }
        for (const listener of handlers.socketIoListeners) {
          listener(request, socket, head);
        }
      },
    },
    {
      name: "daemon",
      match: (pathname) => pathname === MACHINE_WS_UPGRADE_PATH,
      handle: handlers.machineHandler,
    },
    {
      name: "voice_live",
      match: (pathname) => pathname === VOICE_LIVE_STREAM_PATH,
      handle: handlers.voiceLiveHandler,
    },
  ];
  return attachHttpUpgradeRouter(server, routes);
}
