// The web API client's X-Server-Id (api/client.ts's request interceptor), as it goes on the wire:
// - a request that names no server carries the current one;
// - one that names a server keeps it;
// - one that names `false` carries none, whichever server is current (the public Artifact routes:
//   a signed-in reader's current server may be one whose Artifacts are off, #proj-workspace:#74);
// - the server is the one current when the call is made, not when it is answered or retried: a switch
//   right after the call, or while a 401's refresh is out, leaves the request and its retry on the
//   server they were made for (#triage:#664);
// - nor is it resent as another person: if another tab signs in as someone else while the 401's
//   refresh is out, the refresh hands back their token, and the request fails with its 401 instead
//   of going out as them; their session is left alone (#triage:#826). A request sent with a token
//   that names no person (the opaque `at_1` above) is retried as before.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import axios, { AxiosError } from "axios";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import { asArtifactId } from "@botiverse/raft-shared";

import api from "../src/api/client";
import { apiArtifactSource } from "../src/apps/artifacts/apiArtifactSource";
import { publicArtifactView } from "../src/apps/artifacts/publicArtifactApi";
import { useServerStore } from "../src/store/serverStore";

const originalAdapter = api.defaults.adapter;
let sent: Array<{ url: string; serverId: unknown }> = [];

beforeEach(() => {
  sent = [];
  api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
    // What goes on the wire: the adapters send the headers' JSON, which leaves a `false` header out.
    sent.push({ url: config.url ?? "", serverId: config.headers.toJSON()["X-Server-Id"] });
    return { status: 200, statusText: "OK", data: {}, headers: {}, config, request: {} };
  }) as AxiosAdapter;
  useServerStore.setState({ current: { id: "server-current", slug: "current", name: "Current" } } as never);
});

afterEach(() => {
  api.defaults.adapter = originalAdapter;
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("no server named: the current one; a named server: kept; `false`: none", async () => {
  await api.get("/plain");
  await api.get("/named", { headers: { "X-Server-Id": "server-named" } });
  await api.get("/none", { headers: { "X-Server-Id": false } });
  assert.deepEqual(sent, [
    { url: "/plain", serverId: "server-current" },
    { url: "/named", serverId: "server-named" },
    { url: "/none", serverId: undefined },
  ]);
});

test("the public Artifact view and canonical open are sent with no server, though one is current", async () => {
  const id = asArtifactId("pt_3c10b4ed-d947-49df-9031-91ae837f010a");
  await apiArtifactSource.open({ id, version: null });
  assert.deepEqual(sent, [{ url: `/artifacts/${id}/open`, serverId: undefined }]);

  const originalFetch = globalThis.fetch;
  const fetchCalls: Array<{ url: string; headers: Record<string, string> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    return new Response(JSON.stringify({ id }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await publicArtifactView(id);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0]!.url.endsWith(`/api/public/artifacts/${id}`), fetchCalls[0]!.url);
  assert.equal(fetchCalls[0]!.headers["x-server-id"], undefined);
  assert.equal(fetchCalls[0]!.headers.authorization, undefined);
});

test("the server is captured when the call is made: a switch in the same tick doesn't move it", async () => {
  const pending = api.get("/made-on-current");
  useServerStore.setState({ current: { id: "server-switched", slug: "switched", name: "Switched" } } as never);
  await pending;
  await api.get("/made-after-switch");
  assert.deepEqual(sent, [
    { url: "/made-on-current", serverId: "server-current" },
    { url: "/made-after-switch", serverId: "server-switched" },
  ]);
});

test("a 401's retry after the refresh goes to the server the call was made for, though another is current by then", async () => {
  localStorage.setItem("slock_access_token", "at_1");
  localStorage.setItem("slock_refresh_token", "rt_1");
  const originalGlobalAdapter = axios.defaults.adapter;
  let refreshed!: () => void;
  const refreshAnswered = new Promise<void>((resolve) => { refreshed = resolve; });
  // The refresh (utils/refreshCoordinator.ts, on the global axios) answers only once the server has switched.
  axios.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
    await refreshAnswered;
    return { status: 200, statusText: "OK", data: { accessToken: "at_2", refreshToken: "rt_2" }, headers: {}, config, request: {} };
  }) as AxiosAdapter;
  let first = true;
  api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
    const headers = config.headers.toJSON();
    sent.push({ url: `${config.url ?? ""} ${String(headers.Authorization)}`, serverId: headers["X-Server-Id"] });
    if (first) {
      first = false;
      const response = { status: 401, statusText: "Unauthorized", data: {}, headers: {}, config, request: {} };
      throw new AxiosError("Unauthorized", "ERR_BAD_REQUEST", config, {}, response);
    }
    return { status: 200, statusText: "OK", data: {}, headers: {}, config, request: {} };
  }) as AxiosAdapter;
  try {
    const pending = api.get("/channels/c1/members");
    await new Promise((resolve) => setTimeout(resolve, 0));
    useServerStore.setState({ current: { id: "server-switched", slug: "switched", name: "Switched" } } as never);
    refreshed();
    await pending;
  } finally {
    axios.defaults.adapter = originalGlobalAdapter;
    localStorage.removeItem("slock_access_token");
    localStorage.removeItem("slock_refresh_token");
  }
  assert.deepEqual(sent, [
    { url: "/channels/c1/members Bearer at_1", serverId: "server-current" },
    { url: "/channels/c1/members Bearer at_2", serverId: "server-current" },
  ]);
});

// A readable access token, as the server signs them: its subject is the person.
function accessToken(sub: string, jti: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub, type: "access", jti })}.sig`;
}

// A request sent as person-x answers 401; its refresh answers once `duringRefresh` has run.
async function sendThrough401(duringRefresh: () => void): Promise<{ outcome: unknown }> {
  const sentAs = accessToken("person-x", "x1");
  localStorage.setItem("slock_access_token", sentAs);
  localStorage.setItem("slock_refresh_token", "rt_x1");
  const originalGlobalAdapter = axios.defaults.adapter;
  let refreshed!: () => void;
  const refreshAnswered = new Promise<void>((resolve) => { refreshed = resolve; });
  axios.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
    await refreshAnswered;
    const data = { accessToken: accessToken("person-x", "x2"), refreshToken: "rt_x2" };
    return { status: 200, statusText: "OK", data, headers: {}, config, request: {} };
  }) as AxiosAdapter;
  let first = true;
  api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
    const headers = config.headers.toJSON();
    sent.push({ url: `${config.url ?? ""} ${String(headers.Authorization)}`, serverId: headers["X-Server-Id"] });
    if (first) {
      first = false;
      const response = { status: 401, statusText: "Unauthorized", data: {}, headers: {}, config, request: {} };
      throw new AxiosError("Unauthorized", "ERR_BAD_REQUEST", config, {}, response);
    }
    return { status: 200, statusText: "OK", data: {}, headers: {}, config, request: {} };
  }) as AxiosAdapter;
  try {
    const pending = api.get("/channels/c1/members").then(
      (response) => response.status,
      (error: AxiosError) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    duringRefresh();
    refreshed();
    const outcome = await pending;
    // A refresh that wrote its own tokens over the stored ones would show by now.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { outcome };
  } finally {
    axios.defaults.adapter = originalGlobalAdapter;
  }
}

test("a 401's retry after the refresh is not sent as another person who signed in meanwhile", async () => {
  const personY = accessToken("person-y", "y1");
  try {
    const { outcome } = await sendThrough401(() => {
      // Another tab signs in as person-y while this tab's refresh is out.
      localStorage.setItem("slock_access_token", personY);
      localStorage.setItem("slock_refresh_token", "rt_y1");
    });
    assert.ok(outcome instanceof AxiosError, `expected the request to fail, got ${String(outcome)}`);
    assert.equal(outcome.response?.status, 401);
    assert.deepEqual(sent, [
      { url: `/channels/c1/members Bearer ${accessToken("person-x", "x1")}`, serverId: "server-current" },
    ]);
    // Not a logout: person-y's session stays.
    assert.equal(localStorage.getItem("slock_access_token"), personY);
    assert.equal(localStorage.getItem("slock_refresh_token"), "rt_y1");
  } finally {
    localStorage.removeItem("slock_access_token");
    localStorage.removeItem("slock_refresh_token");
  }
});

test("a 401's retry after the refresh is sent when the refreshed token is the same person's", async () => {
  try {
    const { outcome } = await sendThrough401(() => {});
    assert.equal(outcome, 200);
    assert.deepEqual(sent, [
      { url: `/channels/c1/members Bearer ${accessToken("person-x", "x1")}`, serverId: "server-current" },
      { url: `/channels/c1/members Bearer ${accessToken("person-x", "x2")}`, serverId: "server-current" },
    ]);
  } finally {
    localStorage.removeItem("slock_access_token");
    localStorage.removeItem("slock_refresh_token");
  }
});
