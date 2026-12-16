import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import express from "express";

import { observePrimaryError } from "../db/primaryAvailability";
import { RisingWaveOverloadedError } from "../db/risingwave";
import { ImageDecodeBusyError } from "../lib/imageDecodeBusy";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import { addRouteFailureEvent, globalJsonServerErrorHandler, respondToRisingWaveOverload, routeFailureAttrs, sendJsonServerError } from "./errorResponse";

async function withErrorBoundaryApp<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.get("/primary-down", () => {
    const err = Object.assign(new Error("connection lost"), { code: "ECONNRESET" });
    observePrimaryError(err);
    throw new Error("wrapped query", { cause: err });
  });
  app.get("/boom", () => {
    throw new Error('Failed query: select * from "server_members" where "server_members"."server_id" = $1 params: private-server-id');
  });
  app.get("/rw-overloaded", () => {
    throw new RisingWaveOverloadedError(new Error("timeout exceeded when trying to connect"));
  });
  app.get("/rw-overloaded-handled", (req, res) => {
    // A route catch that wraps the read error keeps it as the cause.
    const err = new Error("load failed", { cause: new RisingWaveOverloadedError(new Error("timeout exceeded when trying to connect")) });
    sendJsonServerError(req, res, { error: "Failed to get inbox", logPrefix: "test", err });
  });
  app.get("/rw-overloaded-bare-catch", (_req, res) => {
    try {
      throw new RisingWaveOverloadedError(new Error("timeout exceeded when trying to connect"));
    } catch (err) {
      if (respondToRisingWaveOverload(err, res)) return;
      res.status(500).json({ error: "Failed to get unread counts" });
    }
  });
  app.get("/image-decode-busy", () => {
    throw new ImageDecodeBusyError();
  });
  app.get("/image-decode-busy-handled", (req, res) => {
    sendJsonServerError(req, res, { error: "Failed to upload OAuth client logo", logPrefix: "test", err: new ImageDecodeBusyError() });
  });
  app.get("/typed-conflict", (_req, res) => {
    res.status(409).json({ error: "Machine has assigned agents", code: "MACHINE_HAS_ASSIGNED_AGENTS" });
  });
  app.use(globalJsonServerErrorHandler);

  const server = createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

test("global JSON error boundary sanitizes uncaught 5xx route failures", async () => {
  await withErrorBoundaryApp(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/boom`);
    assert.equal(res.status, 500);
    assert.match(res.headers.get("x-slock-error-id") ?? "", /.+/);

    const body = await res.json() as { error?: string; code?: string; correlationId?: string };
    assert.deepEqual(Object.keys(body).sort(), ["code", "correlationId", "error"]);
    assert.equal(body.error, "Internal server error");
    assert.equal(body.code, "internal_server_error");
    assert.equal(body.correlationId, res.headers.get("x-slock-error-id"));

    const serialized = JSON.stringify(body);
    assert.doesNotMatch(serialized, /Failed query|server_members|params:|private-server-id/i);
  });
});

test("global JSON error boundary does not rewrite explicit typed route responses", async () => {
  await withErrorBoundaryApp(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/typed-conflict`);
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("x-slock-error-id"), null);
    assert.deepEqual(await res.json(), {
      error: "Machine has assigned agents",
      code: "MACHINE_HAS_ASSIGNED_AGENTS",
    });
  });
});

test("a saturated RisingWave pool answers 503 + Retry-After, not 500, on every error path", async () => {
  await withErrorBoundaryApp(async (baseUrl) => {
    for (const path of ["/rw-overloaded", "/rw-overloaded-handled", "/rw-overloaded-bare-catch"]) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 503, path);
      assert.equal(res.headers.get("retry-after"), "2", path);
      assert.deepEqual(await res.json(), {
        error: "Temporarily overloaded, retry shortly",
        code: "rw_overloaded",
        retryable: true,
      }, path);
    }
  });
});

test("a busy image decoder answers 503 + Retry-After to try again, from a route's catch or uncaught", async () => {
  await withErrorBoundaryApp(async (baseUrl) => {
    for (const path of ["/image-decode-busy", "/image-decode-busy-handled"]) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 503, path);
      assert.equal(res.headers.get("retry-after"), "5", path);
      assert.deepEqual(await res.json(), {
        error: "Images can't be processed right now. Try again in a moment.",
        code: "IMAGE_DECODE_BUSY",
      }, path);
    }
  });
});

test("routeFailureAttrs reads the pg error under drizzle's wrapper and never the message", () => {
  // pg names its own errors "error".
  const pg = Object.assign(new Error('insert violates "secret@example.com"'), {
    name: "error",
    code: "23503",
    constraint: "read_mutations_channel_id_fk",
    table: "read_mutations",
  });
  const attrs = routeFailureAttrs(new Error("Failed query: params: secret@example.com", { cause: pg }));
  assert.deepEqual(attrs, {
    error_class: "Error",
    cause_class: "error",
    sqlstate: "23503",
    error_code: "none",
    constraint: "read_mutations_channel_id_fk",
    table: "read_mutations",
  });
  assert.doesNotMatch(JSON.stringify(attrs), /secret/);
});

test("routeFailureAttrs separates connection codes from SQLSTATEs and drops anything else", () => {
  const reset = Object.assign(new Error("reset"), { code: "ECONNRESET", constraint: "not an identifier; drop", table: "x'; drop" });
  assert.deepEqual(routeFailureAttrs(reset), {
    error_class: "Error",
    cause_class: "Error",
    sqlstate: "none",
    error_code: "ECONNRESET",
    constraint: "none",
    table: "none",
  });
  const pipe = routeFailureAttrs(Object.assign(new Error("pipe"), { code: "EPIPE" }));
  assert.equal(pipe.sqlstate, "none");
  assert.equal(pipe.error_code, "EPIPE");
  assert.equal(routeFailureAttrs(Object.assign(new Error("odd"), { code: "secret value" })).error_code, "none");
  assert.equal(routeFailureAttrs("boom").sqlstate, "none");
});

test("addRouteFailureEvent: a bare catch's 500 (GET /messages/sync, /tasks/server) records the SQLSTATE, constraint and table, never the text", () => {
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });
  const pg = Object.assign(new Error('invalid input syntax for type uuid: "secret-param"'), { name: "error", code: "22P02", table: "channels" });
  const root = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
  runWithTraceSpan(root, () => {
    addRouteFailureEvent("messages_sync", new Error("Failed query: select ... params: secret-param", { cause: pg }));
  }, tracer);
  root.end();
  const event = sink.getAllSpans().flatMap((span) => span.events).find((e) => e.name === "server.route.failure");
  assert.equal(event?.attrs?.operation, "messages_sync");
  assert.equal(event?.attrs?.sqlstate, "22P02");
  assert.equal(event?.attrs?.table, "channels");
  assert.equal(event?.attrs?.constraint, "none");
  assert.doesNotMatch(JSON.stringify(sink.getAllSpans()), /secret-param/);
});

test("routeFailureAttrs names a pool that gave no connection in time", () => {
  const attrs = routeFailureAttrs(new Error("wrapped", { cause: new Error("timeout exceeded when trying to connect") }));
  assert.equal(attrs.error_code, "acquire_timeout");
});

test("a primary transport failure returns the same contract even before the breaker trips", async () => {
  vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", "true");
  await withErrorBoundaryApp(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/primary-down`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "5");
    assert.deepEqual(await res.json(), { code: "primary_unavailable", error: "Primary database temporarily unavailable" });
  });
});

afterEach(() => vi.unstubAllEnvs());

test("observe-only preserves the ordinary 500 for a primary transport error", async () => {
  vi.stubEnv("PRIMARY_AVAILABILITY_ENFORCE", "false");
  await withErrorBoundaryApp(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/primary-down`);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("retry-after"), null);
  });
});
