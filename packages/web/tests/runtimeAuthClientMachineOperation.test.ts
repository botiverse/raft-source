import "./helpers/domSetup";

import assert from "node:assert/strict";
import { RuntimeAuthClient, machineOperationPollGivesUp, runtimeAuthRequestError } from "../src/utils/runtimeAuthClient";

// #otter-lounge:#1: the edge closes a request that sends nothing for 30 s, so a
// Claude limit-reset read or redeem asks for `respondAsync` and reads its answer.
function client(steps: Array<unknown>) {
  const posts: Array<{ url: string; body: unknown; serverId: string }> = [];
  const gets: string[] = [];
  const getServers: string[] = [];
  let now = 0;
  const http = {
    post: async <T,>(url: string, body: unknown, serverId: string) => {
      posts.push({ url, body, serverId });
      return steps.shift() as T;
    },
    get: async <T,>(url: string, serverId: string) => {
      gets.push(url);
      getServers.push(serverId);
      const next = steps.shift();
      if (next instanceof Error) throw next;
      return next as T;
    },
  };
  const socket = { current: () => null, onReplaced: () => () => {} };
  const sleep = async (ms: number) => { now += ms; };
  return { posts, gets, getServers, client: new RuntimeAuthClient(http as never, socket as never, () => now, sleep) };
}

const OP = "11111111-2222-4333-8444-555555555555";
const read = { result: { kind: "unsupported", reason: "consent_required" } };

test("a read asks for respondAsync and returns the operation's answer once done", async () => {
  const t = client([{ operationId: OP }, { state: "pending" }, Object.assign(new Error("blip"), { response: { status: 502 } }), { state: "done", status: 200, body: read }]);
  assert.deepEqual(await t.client.readLimitResets("s1", "m1", false), read.result);
  assert.deepEqual(t.posts[0]!.body, { onboardingRequiredReason: true, respondAsync: true });
  assert.deepEqual(t.gets, Array(3).fill(`/servers/s1/machine-operations/${OP}`), "a blip reads again");
});

test("an older server's direct answer is used as is", async () => {
  const t = client([read]);
  assert.deepEqual(await t.client.readLimitResets("s1", "m1", true), read.result);
  assert.equal(t.gets.length, 0);
});

test("a failed operation throws as the HTTP error would; no answer in time throws with no response", async () => {
  const failed = client([{ operationId: OP }, { state: "done", status: 504, body: { code: "computer_timeout", error: "late" } }]);
  const error = await failed.client.redeemLimitReset("s1", "m1", "claude", "key-1234567890abcdef" as never, "weekly").catch((e: unknown) => e);
  assert.deepEqual(runtimeAuthRequestError(error), { status: 504, code: "computer_timeout" });

  const late = client([{ operationId: OP }, ...Array(200).fill({ state: "pending" })]);
  const never = await late.client.readLimitResets("s1", "m1", false).catch((e: unknown) => e);
  assert.deepEqual(runtimeAuthRequestError(never), { status: null, code: null }, "outcome never learned");

  const gone = client([{ operationId: OP }, Object.assign(new Error("gone"), { response: { status: 404 } })]);
  assert.equal(runtimeAuthRequestError(await gone.client.readLimitResets("s1", "m1", false).catch((e: unknown) => e)).status, null);
});

// #proj-frontend:#141: the poll left X-Server-Id to the interceptor (the current
// server), so a person who switched servers mid-install read every poll as 400
// server_id_mismatch until the budget ran out.
test("the start and every poll name the operation's server, not the current one", async () => {
  const t = client([{ operationId: OP }, { state: "pending" }, { state: "pending" }, { state: "done", status: 200, body: { result: { kind: "installed" } } }]);
  await t.client.installRuntime("server-a", "m1", "claude").catch(() => undefined);
  assert.equal(t.posts[0]!.serverId, "server-a");
  assert.deepEqual(t.getServers, ["server-a", "server-a", "server-a"]);
  assert.deepEqual(t.gets, Array(3).fill(`/servers/server-a/machine-operations/${OP}`));
});

test("a refused poll (non-transient 4xx) ends the wait at once; 408 and 429 read again", async () => {
  const refused = client([{ operationId: OP }, Object.assign(new Error("mismatch"), { response: { status: 400, data: { code: "server_id_mismatch" } } }), ...Array(200).fill({ state: "pending" })]);
  const error = await refused.client.readLimitResets("s1", "m1", false).catch((e: unknown) => e);
  assert.deepEqual(runtimeAuthRequestError(error), { status: null, code: null }, "outcome never learned, not the poll's 400");
  assert.equal(refused.gets.length, 1, "no second poll after a 400");

  for (const status of [401, 403]) {
    const t = client([{ operationId: OP }, Object.assign(new Error("refused"), { response: { status } }), ...Array(200).fill({ state: "pending" })]);
    await t.client.readLimitResets("s1", "m1", false).catch(() => undefined);
    assert.equal(t.gets.length, 1, `no second poll after a ${status}`);
  }

  const transient = client([
    { operationId: OP },
    Object.assign(new Error("slow"), { response: { status: 408 } }),
    Object.assign(new Error("busy"), { response: { status: 429 } }),
    new Error("network"),
    { state: "done", status: 200, body: read },
  ]);
  assert.deepEqual(await transient.client.readLimitResets("s1", "m1", false), read.result);
  assert.equal(transient.gets.length, 4);
});

test("machineOperationPollGivesUp: every 4xx but 408 and 429", () => {
  for (const status of [400, 401, 403, 404, 410, 422]) assert.equal(machineOperationPollGivesUp(status), true, String(status));
  for (const status of [null, 408, 429, 500, 502, 503, 504]) assert.equal(machineOperationPollGivesUp(status), false, String(status));
});
