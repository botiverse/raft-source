import { MIDDLEWARE_PHASE_FINISHED_EVENT } from "../tracing/semanticTrace";

/** The `phase` of the pre-handler middleware reads' `db.query.finished` (middleware/auth.ts, middleware/serverFromResource.ts). */
const MIDDLEWARE_QUERY_PHASES = new Set(["auth", "server_membership", "server_from_resource"]);

/**
 * A request span's events without what the pre-handler middleware records
 * (`middleware.phase.finished` and the middleware's own `db.query.finished`),
 * for route tests that pin the handler's phases and query shape. The
 * middleware events have their own test (middleware/middlewarePhaseTrace.api.test.ts).
 */
export function handlerTraceEvents<E extends { name: string; attrs?: Record<string, unknown> }>(events: readonly E[]): E[] {
  return events.filter((event) => {
    if (event.name === MIDDLEWARE_PHASE_FINISHED_EVENT) return false;
    if (event.name === "db.query.finished" && MIDDLEWARE_QUERY_PHASES.has(String(event.attrs?.phase))) return false;
    return true;
  });
}

/**
 * Polls `read` until it returns at least `min` entries (or two seconds pass),
 * for a test that reads a request's spans after its response. The request span
 * (and what ends with it) is recorded on the response's `finish`, which response
 * compression delays until the body is flushed: the client can hold the whole
 * body first. Read the body before calling this.
 */
export async function waitForRequestSpans<A extends readonly unknown[]>(read: () => A, min = 1): Promise<A> {
  for (let i = 0; i < 100; i += 1) {
    const found = read();
    if (found.length >= min) return found;
    // Gives the server's `finish` (delayed by compression) a turn to end the span.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return read();
}
