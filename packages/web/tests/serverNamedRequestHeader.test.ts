// #proj-frontend:#141: a request whose URL names a server sends that server as X-Server-Id.
// A Computer operation (install, upgrade, limit reset, sign-out)
// is started on one server and its answer polled for minutes. Every request names
// that server as X-Server-Id on the wire, whichever server is current by then:
// left to the API client's interceptor, a switch mid-operation made every poll a
// 400 server_id_mismatch until the budget ran out.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";

import api from "../src/api/client";
import { RuntimeAuthClient, runtimeAuthApiHttp } from "../src/utils/runtimeAuthClient";
import { runtimeAccountUsageClient } from "../src/utils/runtimeAccountUsageClient";
import { useServerStore } from "../src/store/serverStore";

const OP = "11111111-2222-4333-8444-555555555555";
const SERVER_A = "aaaaaaaa-0000-4000-8000-000000000001";
const SERVER_B = "bbbbbbbb-0000-4000-8000-000000000002";
const originalAdapter = api.defaults.adapter;
let sent: Array<{ method: string; url: string; serverId: unknown }> = [];
let answers: Array<unknown> = [];

function setCurrent(id: string) {
  useServerStore.setState({ current: { id, slug: id, name: id } } as never);
}

beforeEach(() => {
  sent = [];
  answers = [];
  api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
    sent.push({ method: config.method ?? "", url: config.url ?? "", serverId: config.headers.toJSON()["X-Server-Id"] });
    return { status: 200, statusText: "OK", data: answers.shift() ?? {}, headers: {}, config, request: {} };
  }) as AxiosAdapter;
  setCurrent(SERVER_A);
});

afterEach(() => {
  api.defaults.adapter = originalAdapter;
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("an install started on A polls with A's header after the person switches to B", async () => {
  let polls = 0;
  // Each poll's wait: the person is on B from the first one on.
  const sleep = async () => {
    polls += 1;
    setCurrent(SERVER_B);
  };
  const client = new RuntimeAuthClient(runtimeAuthApiHttp, { current: () => null, onReplaced: () => () => {} }, () => polls, sleep);
  answers = [
    { operationId: OP },
    { state: "pending" },
    { state: "done", status: 200, body: { result: { kind: "already_installed" } } },
  ];
  await client.installRuntime(SERVER_A, "m1", "claude").catch(() => undefined);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map((s) => s.serverId), [SERVER_A, SERVER_A, SERVER_A]);
  assert.deepEqual(sent.slice(1).map((s) => s.url), Array(2).fill(`/servers/${SERVER_A}/machine-operations/${OP}`));
});

test("every runtime-auth and usage request names the server in its URL, not the current one", async () => {
  setCurrent(SERVER_B);
  const client = new RuntimeAuthClient(runtimeAuthApiHttp, { current: () => null, onReplaced: () => () => {} });
  await client.read(SERVER_A, "m1").catch(() => undefined);
  await client.startLogin(SERVER_A, "m1", "claude").catch(() => undefined);
  await client.cancelLogin(SERVER_A, "m1", "claude", "login-1" as never).catch(() => undefined);
  await client.listProviders(SERVER_A, "m1", "claude").catch(() => undefined);
  await runtimeAccountUsageClient.read(SERVER_A, "m1", "codex").catch(() => undefined);
  await runtimeAccountUsageClient.refresh(SERVER_A, "m1", "codex", "manual").catch(() => undefined);
  assert.equal(sent.length, 6);
  for (const request of sent) {
    assert.ok(request.url.startsWith(`/servers/${SERVER_A}/`), request.url);
    assert.equal(request.serverId, SERVER_A, `${request.method} ${request.url}`);
  }
});

test("a member-role Undo for a server the person has left names that server", async () => {
  setCurrent(SERVER_B);
  answers = [[{ userId: "u1", role: "admin" }], {}];
  const outcome = await useServerStore.getState().updateMemberRole("u1", "member", { serverId: SERVER_A, onlyIfRole: "admin" } as never);
  assert.equal(outcome, "updated");
  assert.deepEqual(sent.map((s) => [s.method, s.url, s.serverId]), [
    ["get", `/servers/${SERVER_A}/members`, SERVER_A],
    ["patch", `/servers/${SERVER_A}/members/u1`, SERVER_A],
  ]);
});
