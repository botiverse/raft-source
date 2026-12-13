import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, test, vi } from "vitest";

const mocked = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocked.lookup }));
vi.mock("node:https", async (original) => {
  const actual = await original<typeof import("node:https")>();
  return { ...actual, request: mocked.request, default: { ...actual, request: mocked.request } };
});

import { appOutboundFetchRefusalsTotal } from "../metrics";
import { previewHttp } from "./appLinkPreviewHttp";
import { postPublicHttps } from "./appNotificationDeliveryService";
import {
  APP_OUTBOUND_FETCH_PATHS,
  APP_OUTBOUND_FETCH_REFUSAL_REASONS,
  APP_OUTBOUND_FETCH_REFUSED_LOG_EVENT,
  transportRefusalReason,
} from "./appOutboundRefusals";

afterEach(() => {
  mocked.lookup.mockReset();
  mocked.request.mockReset();
  vi.restoreAllMocks();
});

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const context = { appId: "11111111-1111-4111-8111-111111111111", serverId: "22222222-2222-4222-8222-222222222222" };

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const value of (await appOutboundFetchRefusalsTotal.get()).values) out[`${value.labels.path}/${value.labels.reason}`] = value.value;
  return out;
}

/** The counter's increments while `run` runs, as `path/reason` keys. */
async function recorded(run: () => Promise<unknown>): Promise<string[]> {
  const before = await counts();
  await run().catch(() => undefined);
  const after = await counts();
  return Object.keys(after).filter((key) => after[key] !== (before[key] ?? 0)).flatMap((key) => Array(after[key] - (before[key] ?? 0)).fill(key));
}

type FakeRequest = EventEmitter & { end: (body?: unknown) => void; destroy: (error?: Error) => void };

/** https.request answering with `status`, or failing with `error`, or connecting to `remoteAddress` first. */
function transport(outcome: { status?: number; error?: Error; remoteAddress?: string }) {
  mocked.request.mockImplementation((_options: unknown, onResponse: (res: unknown) => void) => {
    const req = new EventEmitter() as FakeRequest;
    req.destroy = (error) => { if (error) req.emit("error", error); req.emit("close"); };
    req.end = () => {
      if (outcome.remoteAddress) {
        const socket = new EventEmitter() as EventEmitter & { connecting: boolean; remoteAddress: string };
        socket.connecting = true;
        socket.remoteAddress = outcome.remoteAddress;
        req.emit("socket", socket);
        socket.emit("connect");
        return;
      }
      if (outcome.error) { req.destroy(outcome.error); return; }
      const res = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string>; resume: () => void; destroy: () => void };
      res.statusCode = outcome.status ?? 200;
      res.headers = outcome.status === 200 ? { "content-type": "application/json" } : { location: "https://elsewhere.example/next" };
      res.resume = () => {};
      res.destroy = () => {};
      onResponse(res);
      res.emit("data", Buffer.from("{}"));
      res.emit("end");
      req.emit("close");
    };
    return req;
  });
}

function errorWithCode(code: string): Error {
  return Object.assign(new Error(code), { code });
}

const webhook = () => postPublicHttps({ endpointUrl: "https://hooks.example.com:8443/raft/hook?token=secret", body: "{}", headers: {}, timeoutMs: 5000, context });
const preview = () => previewHttp("https://app.example/raft/preview?token=secret", "{}", "assertion", { context });

test("the counter has exactly the agreed labels, every pair present from the start", async () => {
  assert.deepEqual([...APP_OUTBOUND_FETCH_PATHS], ["webhook", "link_preview"]);
  assert.deepEqual([...APP_OUTBOUND_FETCH_REFUSAL_REASONS], ["private_address", "dns_failed", "redirect", "tls", "other"]);
  const metric = await appOutboundFetchRefusalsTotal.get();
  assert.equal(metric.name, "slock_app_outbound_fetch_refusals_total");
  const keys = metric.values.map((value) => `${value.labels.path}/${value.labels.reason}`).sort();
  assert.deepEqual(keys, APP_OUTBOUND_FETCH_PATHS.flatMap((path) => APP_OUTBOUND_FETCH_REFUSAL_REASONS.map((reason) => `${path}/${reason}`)).sort());
  for (const value of metric.values) assert.deepEqual(Object.keys(value.labels).sort(), ["path", "reason"]);
});

test("webhook refusals are counted once each, by reason; an answer that is not 3xx is not a refusal", async () => {
  mocked.lookup.mockRejectedValueOnce(errorWithCode("ENOTFOUND"));
  assert.deepEqual(await recorded(webhook), ["webhook/dns_failed"]);
  mocked.lookup.mockResolvedValueOnce([]);
  assert.deepEqual(await recorded(webhook), ["webhook/dns_failed"]);
  mocked.lookup.mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
  assert.deepEqual(await recorded(webhook), ["webhook/private_address"]);
  assert.equal(mocked.request.mock.calls.length, 0, "refused before any request");

  for (const [outcome, expected] of [
    [{ remoteAddress: "127.0.0.1" }, ["webhook/private_address"]],
    [{ status: 302 }, ["webhook/redirect"]],
    [{ status: 307 }, ["webhook/redirect"]],
    [{ error: errorWithCode("CERT_HAS_EXPIRED") }, ["webhook/tls"]],
    [{ error: errorWithCode("ERR_TLS_CERT_ALTNAME_INVALID") }, ["webhook/tls"]],
    [{ error: errorWithCode("ECONNREFUSED") }, ["webhook/other"]],
    [{ status: 200 }, []],
    [{ status: 500 }, []],
  ] as const) {
    mocked.lookup.mockResolvedValueOnce(PUBLIC);
    transport(outcome);
    assert.deepEqual(await recorded(webhook), expected, JSON.stringify(outcome));
  }
});

test("link preview refusals are counted once each, by reason; the App's own answer is not", async () => {
  assert.deepEqual(await recorded(() => previewHttp("https://app.example:8443/x")), ["link_preview/other"]);
  mocked.lookup.mockRejectedValueOnce(errorWithCode("ENOTFOUND"));
  assert.deepEqual(await recorded(preview), ["link_preview/dns_failed"]);
  mocked.lookup.mockResolvedValueOnce([{ address: "10.0.0.7", family: 4 }]);
  assert.deepEqual(await recorded(preview), ["link_preview/private_address"]);
  mocked.lookup.mockResolvedValueOnce([{ address: "::ffff:127.0.0.1", family: 6 }]);
  assert.deepEqual(await recorded(preview), ["link_preview/private_address"]);
  assert.equal(mocked.request.mock.calls.length, 0, "refused before any request");

  for (const [outcome, expected] of [
    [{ remoteAddress: "10.0.0.7" }, ["link_preview/private_address"]],
    [{ status: 301 }, ["link_preview/redirect"]],
    [{ error: errorWithCode("UNABLE_TO_VERIFY_LEAF_SIGNATURE") }, ["link_preview/tls"]],
    [{ error: errorWithCode("ECONNRESET") }, ["link_preview/other"]],
    [{ status: 200 }, []],
    [{ status: 404 }, []],
  ] as const) {
    mocked.lookup.mockResolvedValueOnce(PUBLIC);
    transport(outcome);
    assert.deepEqual(await recorded(preview), expected, JSON.stringify(outcome));
  }
});

test("each refusal logs one line with the App and Server ids and the host, never the URL's path, query or port", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  mocked.lookup.mockResolvedValueOnce([{ address: "10.0.0.7", family: 4 }]);
  await webhook().catch(() => undefined);
  mocked.lookup.mockResolvedValueOnce(PUBLIC);
  transport({ status: 302 });
  await preview().catch(() => undefined);
  const lines = warn.mock.calls.filter((call) => call[0] === APP_OUTBOUND_FETCH_REFUSED_LOG_EVENT);
  assert.deepEqual(lines.map((call) => call[1]), [
    { event: APP_OUTBOUND_FETCH_REFUSED_LOG_EVENT, path: "webhook", reason: "private_address", app_id: context.appId, server_id: context.serverId, host: "hooks.example.com" },
    { event: APP_OUTBOUND_FETCH_REFUSED_LOG_EVENT, path: "link_preview", reason: "redirect", app_id: context.appId, server_id: context.serverId, host: "app.example" },
  ]);
  assert.doesNotMatch(JSON.stringify(lines), /secret|raft\/hook|raft\/preview|8443|elsewhere/);
});

test("transport failures read as tls only for handshake and certificate codes", () => {
  for (const code of ["CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER"]) {
    assert.equal(transportRefusalReason(errorWithCode(code)), "tls", code);
  }
  assert.equal(transportRefusalReason(Object.assign(new Error("wrapped"), { cause: errorWithCode("CERT_HAS_EXPIRED") })), "tls");
  for (const error of [errorWithCode("ECONNREFUSED"), errorWithCode("ETIMEDOUT"), new Error("Webhook request timed out"), "text"]) {
    assert.equal(transportRefusalReason(error), "other", String(error));
  }
});
