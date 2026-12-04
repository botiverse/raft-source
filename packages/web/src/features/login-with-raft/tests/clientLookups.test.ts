// The App's lookup on many Servers is one request per 50 (`server_ids`), and
// each Server's entry reads as its own single lookup would: 200 the App,
// 403 app_not_available not available, anything else failed. A server from
// before the batch form (400) is asked one Server at a time, as before.
import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../../../api/client", () => ({ default: api }));

import { CLIENT_LOOKUP_BATCH_MAX, lookUpClientOnServers } from "../clientLookups";

const APP = { clientId: "orbital-notes", scope: "openid profile" };
const NOT_AVAILABLE = { error: "This app isn't available to you.", code: "app_not_available" };

function httpError(status: number, data?: unknown) {
  return Object.assign(new Error(String(status)), { response: { status, data } });
}

type Params = { client_id: string; scope: string; server_id?: string; server_ids?: string };

function paramsOf(call: unknown[]): Params {
  return (call[1] as { params: Params }).params;
}

beforeEach(() => {
  api.get.mockReset();
});

test("one request for the Servers; each entry read as its single lookup: ok, not available, failed", async () => {
  api.get.mockResolvedValue({
    data: {
      results: [
        { serverId: "s-ready", status: 200, body: { availability: "ready" } },
        { serverId: "s-refused", status: 403, body: NOT_AVAILABLE },
        { serverId: "s-failed", status: 500, body: { error: "Failed to load OAuth client", code: "lookup_failed" } },
        { serverId: "s-other-403", status: 403, body: { code: "something_else" } },
      ],
    },
  });
  const outcomes = await lookUpClientOnServers(APP, ["s-ready", "s-refused", "s-failed", "s-other-403", "s-missing"]);
  assert.equal(api.get.mock.calls.length, 1);
  assert.equal(api.get.mock.calls[0]![0], "/oauth/clients/lookup");
  assert.deepEqual(paramsOf(api.get.mock.calls[0]!), {
    client_id: "orbital-notes",
    server_ids: "s-ready,s-refused,s-failed,s-other-403,s-missing",
    scope: "openid profile",
  });
  assert.deepEqual(outcomes, [
    { serverId: "s-ready", status: "ok", data: { availability: "ready" } },
    { serverId: "s-refused", status: "notAvailable" },
    { serverId: "s-failed", status: "failed" },
    { serverId: "s-other-403", status: "failed" },
    { serverId: "s-missing", status: "failed" },
  ]);
});

test("more than 50 Servers: one request per 50, the answers in the Servers' order; a repeated Server is asked once", async () => {
  api.get.mockImplementation(async (_url: string, config: { params: Params }) => ({
    data: { results: config.params.server_ids!.split(",").map((serverId) => ({ serverId, status: 200, body: { serverId } })) },
  }));
  const serverIds = Array.from({ length: 120 }, (_, index) => `s-${index}`);
  const outcomes = await lookUpClientOnServers(APP, [...serverIds, "s-3"]);
  assert.deepEqual(api.get.mock.calls.map((call) => paramsOf(call).server_ids!.split(",").length), [CLIENT_LOOKUP_BATCH_MAX, CLIENT_LOOKUP_BATCH_MAX, 20]);
  assert.deepEqual(outcomes.map((outcome) => outcome.serverId), [...serverIds, "s-3"]);
  assert.ok(outcomes.every((outcome) => outcome.status === "ok" && (outcome.data as { serverId: string }).serverId === outcome.serverId));
});

test("the request itself fails: every Server failed; no Servers: no request", async () => {
  api.get.mockRejectedValue(httpError(503));
  assert.deepEqual(await lookUpClientOnServers(APP, ["s-1", "s-2"]), [
    { serverId: "s-1", status: "failed" },
    { serverId: "s-2", status: "failed" },
  ]);
  api.get.mockReset();
  assert.deepEqual(await lookUpClientOnServers(APP, []), []);
  assert.equal(api.get.mock.calls.length, 0);
});

test("a server without the batch form (400): each Server is asked on its own, read as before", async () => {
  api.get.mockImplementation(async (_url: string, config: { params: Params }) => {
    if (config.params.server_ids !== undefined) throw httpError(400, { code: "invalid_input", error: "serverId is required" });
    if (config.params.server_id === "s-ready") return { data: { availability: "ready" } };
    if (config.params.server_id === "s-refused") throw httpError(403, NOT_AVAILABLE);
    if (config.params.server_id === "s-gone") throw httpError(404);
    throw httpError(500);
  });
  const outcomes = await lookUpClientOnServers(APP, ["s-ready", "s-refused", "s-gone", "s-failed"]);
  assert.deepEqual(outcomes, [
    { serverId: "s-ready", status: "ok", data: { availability: "ready" } },
    { serverId: "s-refused", status: "notAvailable" },
    { serverId: "s-gone", status: "notAvailable" },
    { serverId: "s-failed", status: "failed" },
  ]);
  assert.deepEqual(api.get.mock.calls.slice(1).map((call) => paramsOf(call)), ["s-ready", "s-refused", "s-gone", "s-failed"].map((serverId) => ({
    client_id: "orbital-notes",
    server_id: serverId,
    scope: "openid profile",
  })));
});
