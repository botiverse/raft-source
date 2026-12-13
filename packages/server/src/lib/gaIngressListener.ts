import { createServer, type Server } from "node:http";
import { gaIngressLocalPort } from "./requestIngress";

// The Global Accelerator listener (design "API off CloudFront" v3 section 2,
// #371): GA → internal ALB :443 → target group on GA_INGRESS_LOCAL_PORT. A
// request that arrives on that port is `ga` (requestIngress checks
// `req.socket.localPort`), so its `req.ip` is the visitor. Until now the
// server only listened on PORT, and GA traffic could never be `ga`.
//
// Same app, nothing duplicated: this second http.Server owns no handlers of
// its own and hands every `request` and `upgrade` to the main server's
// listeners, so Express, Socket.IO (polling and WebSocket, whose engine wraps
// the main server's request listeners), the machine WebSocket on
// /daemon/connect and the in-flight request tracker all serve it exactly as
// they serve PORT. The socket stays this server's, so `localPort` is the GA
// port everywhere downstream, including the upgrade handlers.

export type GaIngressListener = {
  server: Server;
  port: number;
};

/**
 * The second listener, not yet listening, or null when GA_INGRESS_LOCAL_PORT
 * is unset, invalid, or the same as the main port (a request on it would then
 * be `ga` whatever way it came, so the misconfiguration is refused loudly).
 */
export function createGaIngressListener(
  primary: Server,
  primaryPort: number,
  env: NodeJS.ProcessEnv = process.env,
  log: Pick<Console, "warn"> = console,
): GaIngressListener | null {
  const port = gaIngressLocalPort(env);
  if (port === null) return null;
  if (port === primaryPort) {
    log.warn(`[Slock] GA_INGRESS_LOCAL_PORT equals PORT (${port}); not starting the GA listener, so no request is labelled ga`);
    return null;
  }
  const server = createServer();
  // The internal ALB holds idle connections like the public one: out-idle it
  // the same way (server.ts, task #261).
  server.keepAliveTimeout = primary.keepAliveTimeout;
  server.headersTimeout = primary.headersTimeout;
  server.requestTimeout = primary.requestTimeout;
  server.on("request", (req, res) => {
    primary.emit("request", req, res);
  });
  server.on("upgrade", (req, socket, head) => {
    primary.emit("upgrade", req, socket, head);
  });
  return { server, port };
}
