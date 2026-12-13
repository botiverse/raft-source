import assert from "node:assert/strict";
import {
  HOST_ACCESS_TOKEN_UPDATED_EVENT,
  accessTokenSubject,
  isAccessTokenExpired,
  createHostAccessTokenSync,
  hostAccessTokenSurfaceForPathname,
  isCanonicalArtifactViewerPathname,
  parseHostAccessTokenBinding,
  parseHostAccessTokenBindingStorage,
  parseHostAccessTokenEventDetail,
  resolveHostAccessTokenServerId,
} from "../src/utils/hostAccessTokenSync";
import type {
  HostAccessTokenContext,
  HostAccessTokenBinding,
  HostAccessTokenEventDetail,
} from "../src/utils/hostAccessTokenSync";

const detail = (overrides: Partial<HostAccessTokenEventDetail> = {}): HostAccessTokenEventDetail => ({
  accountId: "account-1",
  serverId: "server-1",
  sessionGeneration: 4,
  webViewGeneration: 7,
  sequence: 1,
  ...overrides,
});

const event = (value: unknown) => new CustomEvent(HOST_ACCESS_TOKEN_UPDATED_EVENT, { detail: value });

function harness(
  expectedBinding: HostAccessTokenBinding | null = {
    accountId: "account-1",
    serverId: "server-1",
    sessionGeneration: 4,
    webViewGeneration: 7,
  },
) {
  const target = new EventTarget();
  const scheduled: Array<() => void> = [];
  const committed: string[] = [];
  let accessTokenReads = 0;
  let storedAccessToken: string | null = "access-2";
  let context: HostAccessTokenContext = {
    hostShell: true,
    surface: "computers",
    accountId: "account-1",
    serverId: "server-1",
  };
  const sync = createHostAccessTokenSync({
    eventTarget: target,
    expectedBinding,
    readContext: () => context,
    readAccessToken: () => {
      accessTokenReads += 1;
      return storedAccessToken;
    },
    commitAccessOnlyToken: (token) => committed.push(token),
    schedule: (task) => scheduled.push(task),
  });
  const flush = () => scheduled.splice(0).forEach((task) => task());
  return {
    target,
    committed,
    accessTokenReads: () => accessTokenReads,
    flush,
    sync,
    setContext: (next: HostAccessTokenContext) => { context = next; },
    setStoredAccessToken: (token: string | null) => { storedAccessToken = token; },
  };
}

test("every native host surface shares the same path classifier", () => {
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/computers"), "computers");
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/settings/billing"), "billing");
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/settings/applications"), "marketplace");
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/settings/integrations"), "marketplace");
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/settings/administration"), "administration");
  assert.equal(hostAccessTokenSurfaceForPathname("/computers"), "computers");
  assert.equal(hostAccessTokenSurfaceForPathname("/settings/billing"), "billing");
  assert.equal(hostAccessTokenSurfaceForPathname("/settings/applications"), "marketplace");
  assert.equal(hostAccessTokenSurfaceForPathname("/settings/integrations"), "marketplace");
  assert.equal(hostAccessTokenSurfaceForPathname("/settings/administration"), "administration");
  assert.equal(hostAccessTokenSurfaceForPathname("/settings/profile"), null);
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/agent/agent-1"), "agent");
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/agent/agent-1/"), "agent");
  assert.equal(hostAccessTokenSurfaceForPathname("/agent/agent-1"), "agent");
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/agent"), null);
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/agent/agent-1/activity"), "agent");
  assert.equal(hostAccessTokenSurfaceForPathname("/agent/agent-1/activity"), "agent");
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/agent/agent-1/extra"), null);
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/agent/agent-1/activity/extra"), null);
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/agents/agent-1"), null);

  // Artifact viewer routes (app origin only): canonical + server-scoped with valid id & version.
  const shortId = "RPHsBjrM5kmbxAzM6hPar9";
  const uuidId = "pt_01234567-89ab-cdef-0123-456789abcdef";
  assert.equal(hostAccessTokenSurfaceForPathname(`/artifacts/${shortId}`), "artifact");
  assert.equal(hostAccessTokenSurfaceForPathname(`/artifacts/${shortId}/`), "artifact");
  assert.equal(hostAccessTokenSurfaceForPathname(`/artifacts/${shortId}/v/2`), "artifact");
  assert.equal(hostAccessTokenSurfaceForPathname(`/artifacts/${uuidId}`), "artifact");
  assert.equal(hostAccessTokenSurfaceForPathname(`/artifacts/${uuidId}/v/12`), "artifact");
  assert.equal(hostAccessTokenSurfaceForPathname(`/s/dev/artifacts/${shortId}`), "artifact");
  assert.equal(hostAccessTokenSurfaceForPathname(`/s/dev/artifacts/${shortId}/v/3`), "artifact");
  assert.equal(hostAccessTokenSurfaceForPathname(`/s/dev/artifacts/${uuidId}`), "artifact");
  assert.equal(isCanonicalArtifactViewerPathname(`/artifacts/${shortId}`), true);
  assert.equal(isCanonicalArtifactViewerPathname(`/artifacts/${shortId}/v/2`), true);
  assert.equal(isCanonicalArtifactViewerPathname(`/s/dev/artifacts/${shortId}`), false);

  // Excluded Artifact paths: list routes, mobile warm-slot placeholder, invalid id/version, extra segments, embed.
  assert.equal(hostAccessTokenSurfaceForPathname("/artifacts"), null);
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/artifacts"), null);
  assert.equal(hostAccessTokenSurfaceForPathname("/artifacts/raft-app-warm"), null);
  assert.equal(hostAccessTokenSurfaceForPathname("/s/dev/artifacts/raft-app-warm"), null);
  assert.equal(hostAccessTokenSurfaceForPathname(`/artifacts/${shortId}/v/0`), null);
  assert.equal(hostAccessTokenSurfaceForPathname(`/artifacts/${shortId}/v/abc`), null);
  assert.equal(hostAccessTokenSurfaceForPathname(`/artifacts/${shortId}/extra`), null);
  assert.equal(hostAccessTokenSurfaceForPathname(`/artifacts/${shortId}/v/2/extra`), null);
  assert.equal(hostAccessTokenSurfaceForPathname(`/s/dev/artifacts/${shortId}/extra`), null);
  assert.equal(hostAccessTokenSurfaceForPathname(`/embed/artifacts/${shortId}`), null);
  assert.equal(hostAccessTokenSurfaceForPathname("/artifacts/%E0%A4%A"), null);
});

test("event detail is access-only fence metadata with strict integer generations", () => {
  assert.deepEqual(parseHostAccessTokenEventDetail(detail()), detail());
  assert.equal(parseHostAccessTokenEventDetail({ ...detail(), sequence: 1.5 }), null);
  assert.equal(parseHostAccessTokenEventDetail({ ...detail(), sessionGeneration: -1 }), null);
  assert.equal(parseHostAccessTokenEventDetail({ ...detail(), accessToken: "must-not-be-consumed" }), null);
  assert.equal(parseHostAccessTokenEventDetail({ ...detail(), futureField: true }), null);
});

test("document-start binding storage is exact, finite, and fail-closed", () => {
  const binding = {
    accountId: "account-1",
    serverId: "server-1",
    sessionGeneration: 4,
    webViewGeneration: 7,
  };
  assert.deepEqual(parseHostAccessTokenBinding(binding), binding);
  assert.deepEqual(parseHostAccessTokenBindingStorage(JSON.stringify(binding)), binding);
  assert.equal(parseHostAccessTokenBindingStorage(null), null);
  assert.equal(parseHostAccessTokenBindingStorage("not-json"), null);
  assert.equal(parseHostAccessTokenBinding({ ...binding, sequence: 1 }), null);
  assert.equal(parseHostAccessTokenBinding({ ...binding, accountId: "" }), null);
  assert.equal(parseHostAccessTokenBinding({ ...binding, webViewGeneration: -1 }), null);
});

test("the expected document binding is latched and cannot be retargeted after install", () => {
  const binding = {
    accountId: "account-1",
    serverId: "server-1",
    sessionGeneration: 4,
    webViewGeneration: 7,
  };
  const h = harness(binding);
  binding.webViewGeneration = 99;
  h.target.dispatchEvent(event(detail({ webViewGeneration: 99, sequence: 1 })));
  assert.equal(h.accessTokenReads(), 0);
  h.target.dispatchEvent(event(detail({ webViewGeneration: 7, sequence: 1 })));
  h.flush();
  assert.deepEqual(h.committed, ["access-2"]);
  h.sync.close();
});

test("host event rereads storage and commits only the latest single-flight token", () => {
  const h = harness();
  h.target.dispatchEvent(event(detail({ sequence: 1 })));
  h.setStoredAccessToken("access-3");
  h.target.dispatchEvent(event(detail({ sequence: 2 })));
  assert.deepEqual(h.committed, []);

  h.flush();
  assert.deepEqual(h.committed, ["access-3"]);
  h.sync.close();
});

test("only sequence advances inside the exact bootstrapped binding", () => {
  const h = harness();
  h.target.dispatchEvent(event(detail({ sequence: 9 })));
  h.setStoredAccessToken("stale-sequence");
  h.target.dispatchEvent(event(detail({ sequence: 8 })));
  h.setStoredAccessToken("wrong-binding");
  h.target.dispatchEvent(event(detail({ webViewGeneration: 8, sequence: 99 })));

  h.flush();
  assert.deepEqual(h.committed, ["access-2"]);
  h.sync.close();
});

test("first wrong generation and same-account ABA old binding never read or commit the token", () => {
  const unbootstrapped = harness(null);
  unbootstrapped.target.dispatchEvent(event(detail()));
  assert.equal(unbootstrapped.accessTokenReads(), 0, "missing bootstrap must fail closed");
  unbootstrapped.sync.close();

  const current = harness({
    accountId: "account-1",
    serverId: "server-1",
    sessionGeneration: 8,
    webViewGeneration: 12,
  });
  current.target.dispatchEvent(
    event(detail({ sessionGeneration: 99, webViewGeneration: 99, sequence: 999 })),
  );
  assert.equal(current.accessTokenReads(), 0, "wrong binding must be rejected before storage read");

  current.target.dispatchEvent(
    event(detail({ sessionGeneration: 7, webViewGeneration: 11, sequence: 9999 })),
  );
  assert.equal(current.accessTokenReads(), 0, "old ABA binding must not self-establish truth");

  current.setStoredAccessToken("fresh-current-token");
  current.target.dispatchEvent(
    event(detail({ sessionGeneration: 8, webViewGeneration: 12, sequence: 1 })),
  );
  current.flush();
  assert.deepEqual(current.committed, ["fresh-current-token"]);
  current.sync.close();
});

test("missing token, logout, cross-server, stale and duplicate events fail closed", () => {
  const h = harness();
  h.setStoredAccessToken(null);
  h.target.dispatchEvent(event(detail({ sequence: 1 })));
  h.flush();

  h.setStoredAccessToken("access-4");
  h.setContext({ hostShell: false, surface: "billing", accountId: "account-1", serverId: "server-1" });
  h.target.dispatchEvent(event(detail({ sequence: 2 })));
  h.setContext({ hostShell: true, surface: "billing", accountId: null, serverId: "server-1" });
  h.target.dispatchEvent(event(detail({ sequence: 3 })));
  h.setContext({ hostShell: true, surface: "billing", accountId: "account-1", serverId: "server-2" });
  h.target.dispatchEvent(event(detail({ sequence: 4 })));
  h.setContext({ hostShell: true, surface: "billing", accountId: "account-1", serverId: "server-1" });
  h.target.dispatchEvent(event(detail({ sessionGeneration: 3, sequence: 99 })));
  h.target.dispatchEvent(event(detail({ sequence: 5 })));
  h.target.dispatchEvent(event(detail({ sequence: 5 })));
  h.flush();

  assert.deepEqual(h.committed, ["access-4"]);
  h.sync.close();
});

test("the agent page takes a renewal for its own server and refuses another server's", () => {
  // The context surface comes from the real pathname classifier, as it does in the auth store.
  const agentPage = (serverId: string): HostAccessTokenContext => ({
    hostShell: true,
    surface: hostAccessTokenSurfaceForPathname("/s/dev/agent/agent-1"),
    accountId: "account-1",
    serverId,
  });

  const sameServer = harness();
  sameServer.setContext(agentPage("server-1"));
  sameServer.setStoredAccessToken("access-agent");
  sameServer.target.dispatchEvent(event(detail({ sequence: 1 })));
  sameServer.flush();
  assert.deepEqual(sameServer.committed, ["access-agent"]);
  sameServer.sync.close();

  // The page is showing another server than the one the host bound the token to.
  const crossServer = harness();
  crossServer.setContext(agentPage("server-2"));
  crossServer.setStoredAccessToken("access-agent");
  crossServer.target.dispatchEvent(event(detail({ sequence: 1 })));
  crossServer.flush();
  assert.deepEqual(crossServer.committed, []);
  assert.equal(crossServer.accessTokenReads(), 0);
  crossServer.sync.close();

  // The host event names another server than the bootstrapped binding.
  const retargeted = harness();
  retargeted.setContext(agentPage("server-1"));
  retargeted.target.dispatchEvent(event(detail({ serverId: "server-2", sequence: 1 })));
  retargeted.flush();
  assert.deepEqual(retargeted.committed, []);
  retargeted.sync.close();

  // A stale session or WebView generation is refused on the agent page as well.
  const staleGeneration = harness();
  staleGeneration.setContext(agentPage("server-1"));
  staleGeneration.target.dispatchEvent(event(detail({ sessionGeneration: 3, sequence: 1 })));
  staleGeneration.target.dispatchEvent(event(detail({ webViewGeneration: 6, sequence: 2 })));
  staleGeneration.flush();
  assert.deepEqual(staleGeneration.committed, []);
  staleGeneration.sync.close();
});

test("canonical Artifact viewer accepts host renewals across joint/cross-server/public states while staying fail-closed", () => {
  const shortId = "RPHsBjrM5kmbxAzM6hPar9";
  const binding: HostAccessTokenBinding = {
    accountId: "account-1",
    serverId: "server-1",
    sessionGeneration: 4,
    webViewGeneration: 7,
  };
  const canonicalPath = `/artifacts/${shortId}`;
  const serverScopedPath = `/s/dev/artifacts/${shortId}`;

  // Canonical `/artifacts/:id` resolves serverId from the latched host binding even when
  // `useServerStore.current` is null (boot / external public Artifact) or another server (joint / cross-server).
  const canonical = harness(binding);
  canonical.setContext({
    hostShell: true,
    surface: hostAccessTokenSurfaceForPathname(canonicalPath),
    accountId: "account-1",
    serverId: resolveHostAccessTokenServerId(canonicalPath, null, binding),
    topWindow: true,
  });
  canonical.setStoredAccessToken("access-artifact-public");
  canonical.target.dispatchEvent(event(detail({ sequence: 1 })));
  canonical.flush();

  canonical.setContext({
    hostShell: true,
    surface: hostAccessTokenSurfaceForPathname(`${canonicalPath}/v/2`),
    accountId: "account-1",
    serverId: resolveHostAccessTokenServerId(`${canonicalPath}/v/2`, "server-2", binding),
    topWindow: true,
  });
  canonical.setStoredAccessToken("access-artifact-joint");
  canonical.target.dispatchEvent(event(detail({ sequence: 2 })));
  canonical.flush();
  assert.deepEqual(canonical.committed, ["access-artifact-public", "access-artifact-joint"]);

  // Still refuses another server's event, logout, warm placeholder, or iframe context.
  canonical.setStoredAccessToken("must-not-commit");
  canonical.target.dispatchEvent(event(detail({ serverId: "server-2", sequence: 3 })));
  canonical.setContext({
    hostShell: true,
    surface: hostAccessTokenSurfaceForPathname(canonicalPath),
    accountId: null,
    serverId: resolveHostAccessTokenServerId(canonicalPath, "server-1", binding),
    topWindow: true,
  });
  canonical.target.dispatchEvent(event(detail({ sequence: 4 })));
  canonical.setContext({
    hostShell: true,
    surface: hostAccessTokenSurfaceForPathname("/artifacts/raft-app-warm"),
    accountId: "account-1",
    serverId: resolveHostAccessTokenServerId("/artifacts/raft-app-warm", "server-1", binding),
    topWindow: true,
  });
  canonical.target.dispatchEvent(event(detail({ sequence: 5 })));
  canonical.setContext({
    hostShell: true,
    surface: hostAccessTokenSurfaceForPathname(canonicalPath),
    accountId: "account-1",
    serverId: resolveHostAccessTokenServerId(canonicalPath, "server-1", binding),
    topWindow: false,
  });
  canonical.target.dispatchEvent(event(detail({ sequence: 6 })));
  canonical.flush();
  assert.deepEqual(canonical.committed, ["access-artifact-public", "access-artifact-joint"]);
  canonical.sync.close();

  // Server-scoped `/s/:slug/artifacts/:id` still enforces `currentServerId === binding.serverId`.
  const serverScoped = harness(binding);
  serverScoped.setContext({
    hostShell: true,
    surface: hostAccessTokenSurfaceForPathname(serverScopedPath),
    accountId: "account-1",
    serverId: resolveHostAccessTokenServerId(serverScopedPath, "server-2", binding),
    topWindow: true,
  });
  serverScoped.setStoredAccessToken("must-not-commit-cross-server");
  serverScoped.target.dispatchEvent(event(detail({ sequence: 1 })));
  serverScoped.flush();
  assert.deepEqual(serverScoped.committed, []);

  serverScoped.setContext({
    hostShell: true,
    surface: hostAccessTokenSurfaceForPathname(serverScopedPath),
    accountId: "account-1",
    serverId: resolveHostAccessTokenServerId(serverScopedPath, "server-1", binding),
    topWindow: true,
  });
  serverScoped.setStoredAccessToken("access-server-scoped");
  serverScoped.target.dispatchEvent(event(detail({ sequence: 2 })));
  serverScoped.flush();
  assert.deepEqual(serverScoped.committed, ["access-server-scoped"]);
  serverScoped.sync.close();
});

test("context changes before the scheduled commit and page disposal both cancel updates", () => {
  const h = harness();
  h.target.dispatchEvent(event(detail()));
  h.setContext({ hostShell: true, surface: "computers", accountId: "account-1", serverId: "server-2" });
  h.flush();
  assert.deepEqual(h.committed, []);

  h.setContext({ hostShell: true, surface: "computers", accountId: "account-1", serverId: "server-1" });
  h.target.dispatchEvent(new Event("pagehide"));
  h.target.dispatchEvent(event(detail({ sequence: 2 })));
  h.flush();
  assert.deepEqual(h.committed, []);
});

test("JWT subject fallback accepts only access-token claims", () => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  assert.equal(accessTokenSubject(`x.${encode({ sub: "account-1", type: "access" })}.x`), "account-1");
  assert.equal(accessTokenSubject(`x.${encode({ sub: "account-1", type: "refresh" })}.x`), null);
  assert.equal(accessTokenSubject("not-a-jwt"), null);
});

function jwtWith(claims: Record<string, unknown>): string {
  const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}.signature`;
}

test("isAccessTokenExpired reads exp, with a skew before the real expiry", () => {
  const now = 1_800_000_000_000;
  const token = (expSecondsFromNow: number) => jwtWith({ sub: "u", type: "access", exp: now / 1000 + expSecondsFromNow });
  assert.equal(isAccessTokenExpired(token(-1), now), true);
  assert.equal(isAccessTokenExpired(token(10), now), true, "inside the 30s skew counts as expired");
  assert.equal(isAccessTokenExpired(token(600), now), false);
  assert.equal(isAccessTokenExpired(token(10), now, 0), false);
});

test("isAccessTokenExpired treats an unreadable or exp-less token as not expired", () => {
  const now = 1_800_000_000_000;
  assert.equal(isAccessTokenExpired(null, now), false);
  assert.equal(isAccessTokenExpired("not-a-jwt", now), false);
  assert.equal(isAccessTokenExpired("a.%%%.c", now), false);
  assert.equal(isAccessTokenExpired(jwtWith({ sub: "u", type: "access" }), now), false);
  assert.equal(isAccessTokenExpired(jwtWith({ sub: "u", exp: "soon" }), now), false);
});
