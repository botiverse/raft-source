import type { Request } from "express";
import parseurl from "parseurl";

/**
 * The body of the Server's answer to a request no route takes (app.ts's
 * catch-all): the one definition of it. The code is the listed
 * `unsupported_capability`, so a client tells "this Server has no such route"
 * (isRouteMissing) from a route's own 404. The sentence is the same for every
 * path and every hidden gate, so it says nothing about any one route. `path`
 * is the request's path as the caller sent it, without the query. A route
 * that refuses while it is off
 * keeps its own code (e.g. `*_disabled`); a gate that hides a route calls
 * next() and so answers this.
 */
export const UNKNOWN_ROUTE_SENTENCE = "This Server has no such route. It may run an older version than your client, or the feature isn't available here.";

export function unknownRouteBody(path: string): { error: typeof UNKNOWN_ROUTE_SENTENCE; code: "unsupported_capability"; path: string } {
  return { error: UNKNOWN_ROUTE_SENTENCE, code: "unsupported_capability", path };
}

/**
 * The request's path as the caller sent it, parsed as Express parses req.path
 * but from `originalUrl`: a URL rewritten on the way (unfindableAgentGate.ts
 * swaps in the nil UUID for an assistant the caller may not find) must not show
 * in the answer, or it tells a hidden agent from one that isn't there.
 */
export function requestedPath(req: Request): string {
  return parseurl.original(req)?.pathname ?? req.path;
}
