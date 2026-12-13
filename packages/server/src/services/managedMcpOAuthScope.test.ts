import assert from "node:assert/strict";
import { startManagedMcpOAuth } from "./managedMcpGateway";
import {
  ManagedMcpOAuthProvider,
  managedMcpOAuthSignInScope,
  type ManagedMcpIgnoredResourceScopes,
  type ManagedMcpOAuthStorage,
} from "./managedMcpOAuthProvider";

// #proj-apps:#145: a sign-in asks for `offline_access` when the authorization server advertises it,
// so a provider like Amplitude (which lists it only in its own metadata, not the resource's)
// issues a refresh token. Each case runs the real SDK auth() against fake metadata.

const ENDPOINT = "https://mcp.example.test/mcp";
const ISSUER = "https://auth.example.test";
const REDIRECT = "https://raft.example.test/api/mcp/oauth/callback";

type Setup = {
  /** Served as is; a non-array or non-string entries model a malformed document. */
  resourceScopes?: unknown;
  asScopes?: string[];
  cimd?: boolean;
};

function fakeServer(setup: Setup) {
  const registrations: Array<Record<string, unknown>> = [];
  const requests: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    requests.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}`);
    if (url.hostname === "mcp.example.test" && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({
        resource: ENDPOINT,
        authorization_servers: [ISSUER],
        ...(setup.resourceScopes ? { scopes_supported: setup.resourceScopes } : {}),
      });
    }
    if (url.hostname === "auth.example.test" && url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        registration_endpoint: `${ISSUER}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        ...(setup.asScopes ? { scopes_supported: setup.asScopes } : {}),
        ...(setup.cimd ? { client_id_metadata_document_supported: true } : {}),
      });
    }
    if (url.hostname === "auth.example.test" && url.pathname === "/register" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      registrations.push(body);
      return Response.json({ ...body, client_id: `dcr-client-${registrations.length}` }, { status: 201 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, registrations, requests };
}

async function signIn(setup: Setup, storage: Partial<ManagedMcpOAuthStorage> = {}) {
  const server = fakeServer(setup);
  const stored: ManagedMcpOAuthStorage = { redirectUrl: REDIRECT, ...storage };
  const ignored: ManagedMcpIgnoredResourceScopes[] = [];
  const provider = new ManagedMcpOAuthProvider(stored, async () => {}, "fixed-state", (report) => ignored.push(report));
  assert.equal(await startManagedMcpOAuth(ENDPOINT, provider, server.fetchFn), "REDIRECT");
  const authorizationUrl = new URL(provider.authorizationUrl!);
  return { ...server, storage: stored, authorizationUrl, scope: authorizationUrl.searchParams.get("scope"), ignored };
}

const AMPLITUDE_LIKE: Setup = {
  resourceScopes: ["all:read", "all:write"],
  asScopes: ["all:read", "all:write", "offline_access"],
};

test("offline_access is added to registration and authorization when the authorization server advertises it", async () => {
  const result = await signIn(AMPLITUDE_LIKE);
  assert.equal(result.registrations.length, 1);
  assert.equal(result.registrations[0]!.scope, "all:read all:write offline_access", "the DCR body");
  assert.equal(result.scope, "all:read all:write offline_access", "the authorization URL");
  assert.equal(result.authorizationUrl.searchParams.get("prompt"), "consent", "the SDK asks for consent with offline_access");
  assert.equal(result.storage.clientInformation?.client_id, "dcr-client-1");
  assert.equal(
    result.requests.filter((request) => request.includes("/.well-known/")).length,
    2,
    "discovery runs once (resource + authorization server); auth() reuses it",
  );
});

test("offline_access is not added when the authorization server does not advertise it", async () => {
  const result = await signIn({ resourceScopes: ["all:read", "all:write"], asScopes: ["all:read", "all:write"] });
  assert.equal(result.registrations[0]!.scope, "all:read all:write");
  assert.equal(result.scope, "all:read all:write");
  assert.equal(result.authorizationUrl.searchParams.get("prompt"), null);
});

test("offline_access is not added on its own when the resource lists no scopes", async () => {
  const result = await signIn({ asScopes: ["offline_access"] });
  assert.equal(result.registrations[0]!.scope, undefined, "no scope registered, as before");
  assert.equal(result.scope, null, "no scope requested: the server grants its default");
});

test("a resource that already lists offline_access is requested as listed", async () => {
  assert.equal(
    managedMcpOAuthSignInScope({
      resourceMetadata: { resource: ENDPOINT, scopes_supported: ["offline_access", "read"] },
      authorizationServerMetadata: undefined,
    }),
    "offline_access read",
  );
});

test("a CIMD client asks for offline_access without registering", async () => {
  const result = await signIn({ ...AMPLITUDE_LIKE, cimd: true }, { clientMetadataUrl: "https://raft.example.test/api/mcp/oauth/client-metadata" });
  assert.equal(result.registrations.length, 0);
  assert.equal(result.authorizationUrl.searchParams.get("client_id"), "https://raft.example.test/api/mcp/oauth/client-metadata");
  assert.equal(result.scope, "all:read all:write offline_access");
});

test("a stored registration without offline_access registers again; one that has it, or lists no scope, is kept", async () => {
  const stale = await signIn(AMPLITUDE_LIKE, {
    clientInformation: { client_id: "old-client", issuer: ISSUER, redirect_uris: [REDIRECT], scope: "all:read all:write" },
  });
  assert.equal(stale.registrations.length, 1, "the old registration lacks a scope now requested");
  assert.equal(stale.registrations[0]!.scope, "all:read all:write offline_access");
  assert.equal(stale.authorizationUrl.searchParams.get("client_id"), "dcr-client-1");

  const current = await signIn(AMPLITUDE_LIKE, {
    clientInformation: { client_id: "current-client", issuer: ISSUER, redirect_uris: [REDIRECT], scope: "all:read all:write offline_access" },
  });
  assert.equal(current.registrations.length, 0);
  assert.equal(current.authorizationUrl.searchParams.get("client_id"), "current-client");
  assert.equal(current.scope, "all:read all:write offline_access");

  const unscoped = await signIn(AMPLITUDE_LIKE, {
    clientInformation: { client_id: "unscoped-client", issuer: ISSUER, redirect_uris: [REDIRECT] },
  });
  assert.equal(unscoped.registrations.length, 0, "a registration that recorded no scope limit is kept");
  assert.equal(unscoped.authorizationUrl.searchParams.get("client_id"), "unscoped-client");
  assert.equal(unscoped.scope, "all:read all:write offline_access");
});

test("a registered client with fixed scopes is unchanged", async () => {
  const result = await signIn(AMPLITUDE_LIKE, {
    configuredClient: { clientId: "own-client", tokenEndpointAuthMethod: "none", scope: "all:read" },
  });
  assert.equal(result.registrations.length, 0);
  assert.equal(result.scope, "all:read", "its own scope, never offline_access");
  assert.equal(result.authorizationUrl.searchParams.get("prompt"), null);
});

test("a registered client without scopes keeps the SDK's default request", async () => {
  const result = await signIn(AMPLITUDE_LIKE, {
    configuredClient: { clientId: "own-client", tokenEndpointAuthMethod: "none" },
  });
  assert.equal(result.registrations.length, 0);
  assert.equal(result.scope, "all:read all:write", "the resource's scopes, as before");
});

// A remote `scopes_supported` goes into the authorization URL and the registration request, so it
// is bounded like a registered client's scope (MANAGED_MCP_OAUTH_CLIENT_SCOPE_MAX, 4000 characters).
// An unusable list is treated as absent (the server's default), never cut to an arbitrary subset.
describe("an unusable resource scopes_supported is treated as absent", () => {
  const MANY = Array.from({ length: 1000 }, (_, index) => `scope:${index}`); // joined: 8889 characters

  test("too many scopes: none requested or registered, and auth() does not fall back to the list", async () => {
    const result = await signIn({ resourceScopes: MANY, asScopes: ["offline_access"] });
    assert.equal(result.registrations.length, 1);
    assert.equal(result.registrations[0]!.scope, undefined, "the DCR body");
    assert.equal(result.scope, null, "the authorization URL");
    assert.equal(result.storage.discoveryState?.resourceMetadata?.scopes_supported, undefined, "dropped from the saved discovery");
    assert.equal(result.storage.discoveryState?.resourceMetadata?.resource, ENDPOINT, "the rest of the metadata is kept");
  });

  test("one oversized scope", async () => {
    const result = await signIn({ resourceScopes: ["read", "x".repeat(4001)], asScopes: ["offline_access"] });
    assert.equal(result.registrations[0]!.scope, undefined);
    assert.equal(result.scope, null);
  });

  test("an entry that is not a scope-token", async () => {
    for (const bad of ["read write", "a\"b", "a\\b", "line\nbreak", "é"]) {
      const result = await signIn({ resourceScopes: ["read", bad], asScopes: ["offline_access"] });
      assert.equal(result.scope, null, JSON.stringify(bad));
    }
  });

  test("non-string entries or a non-array list", () => {
    const authorizationServerMetadata = { issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, response_types_supported: ["code"], scopes_supported: ["offline_access"] };
    for (const scopes of [["read", 7], ["read", null], ["read", ["write"]], "read write"]) {
      assert.equal(
        managedMcpOAuthSignInScope({ resourceMetadata: { resource: ENDPOINT, scopes_supported: scopes as string[] }, authorizationServerMetadata }),
        undefined,
        JSON.stringify(scopes),
      );
    }
  });

  test("an authorization server list that is not an array never adds offline_access", () => {
    assert.equal(
      managedMcpOAuthSignInScope({
        resourceMetadata: { resource: ENDPOINT, scopes_supported: ["read"] },
        authorizationServerMetadata: { issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, response_types_supported: ["code"], scopes_supported: "offline_access" as unknown as string[] },
      }),
      "read",
    );
  });

  test("at the limit: the list is requested, offline_access only while it still fits", async () => {
    const atLimit = ["a".repeat(1999), "b".repeat(2000)]; // joined: exactly 4000
    const full = await signIn({ resourceScopes: atLimit, asScopes: ["offline_access"] });
    assert.equal(full.scope, atLimit.join(" "), "no room for offline_access");
    assert.equal(full.registrations[0]!.scope, atLimit.join(" "));

    const roomy = ["a".repeat(1999), "b".repeat(1985)]; // joined: 3985, + " offline_access" = 4000
    const withOffline = await signIn({ resourceScopes: roomy, asScopes: ["offline_access"] });
    assert.equal(withOffline.scope, `${roomy.join(" ")} offline_access`);
  });

  test("empty entries are still skipped and ordinary metadata is unchanged", async () => {
    const result = await signIn({ resourceScopes: ["all:read", "", "all:write"], asScopes: AMPLITUDE_LIKE.asScopes });
    assert.equal(result.scope, "all:read all:write offline_access");
    assert.deepEqual(result.storage.discoveryState?.resourceMetadata?.scopes_supported, ["all:read", "", "all:write"], "a usable list is saved as served");
  });
});

// Tenny de14f517: treating the list as absent means no offline_access, so possibly no refresh token
// and repeated sign-ins. The provider says why, once per sign-in, with the cause and entry count only.
describe("an ignored resource scopes_supported is reported with its cause, never its content", () => {
  const SECRET = "tenant-4821:private";

  test("oversized: entries joined over the limit", async () => {
    const scopes = [SECRET, ...Array.from({ length: 999 }, (_, index) => `scope:${index}`)];
    const result = await signIn({ resourceScopes: scopes, asScopes: ["offline_access"] });
    assert.deepEqual(result.ignored, [{ cause: "oversized", entryCount: 1000 }]);
    assert.ok(!JSON.stringify(result.ignored).includes(SECRET));
  });

  test("oversized: one entry over the limit", async () => {
    const result = await signIn({ resourceScopes: ["read", "x".repeat(4001)], asScopes: ["offline_access"] });
    assert.deepEqual(result.ignored, [{ cause: "oversized", entryCount: 2 }]);
  });

  test("malformed_entry: an entry that is not a scope-token", async () => {
    const result = await signIn({ resourceScopes: [SECRET, "", `${SECRET} with space`], asScopes: ["offline_access"] });
    assert.deepEqual(result.ignored, [{ cause: "malformed_entry", entryCount: 3 }], "empty entries are counted as served");
    assert.ok(!JSON.stringify(result.ignored).includes(SECRET));
  });

  test("malformed_entry and not_array, as the provider sees them", async () => {
    // The SDK's discovery drops a resource document whose list is not an array of strings (no
    // resource metadata at all), so these reach the provider only from a discovery that does not
    // validate; the provider checks them anyway.
    for (const [scopes, expected] of [
      [["read", 7], { cause: "malformed_entry", entryCount: 2 }],
      [["read", null, "write"], { cause: "malformed_entry", entryCount: 3 }],
      [SECRET, { cause: "not_array" }],
      [{ scope: SECRET }, { cause: "not_array" }],
    ] as const) {
      const ignored: ManagedMcpIgnoredResourceScopes[] = [];
      const provider = new ManagedMcpOAuthProvider({ redirectUrl: REDIRECT }, async () => {}, "fixed-state", (report) => ignored.push(report));
      const scope = await provider.signInScope(async () => ({
        authorizationServerUrl: ISSUER,
        resourceMetadata: { resource: ENDPOINT, scopes_supported: scopes as unknown as string[] },
      }));
      assert.equal(scope, undefined, JSON.stringify(scopes));
      assert.deepEqual(ignored, [expected], JSON.stringify(scopes));
      assert.ok(!JSON.stringify(ignored).includes(SECRET));
    }
  });

  test("nothing is reported for ordinary, empty-entry, absent or at-limit lists, nor for a registered client", async () => {
    for (const setup of [
      AMPLITUDE_LIKE,
      { resourceScopes: ["all:read", "", "all:write"], asScopes: ["offline_access"] },
      { asScopes: ["offline_access"] },
      { resourceScopes: [], asScopes: ["offline_access"] },
      { resourceScopes: ["a".repeat(1999), "b".repeat(2000)], asScopes: ["offline_access"] },
    ]) {
      assert.deepEqual((await signIn(setup)).ignored, [], JSON.stringify(setup).slice(0, 80));
    }
    const registered = await signIn({ resourceScopes: ["x".repeat(5000)] }, {
      configuredClient: { clientId: "own-client", tokenEndpointAuthMethod: "none", scope: "all:read" },
    });
    assert.deepEqual(registered.ignored, [], "a registered client runs no discovery here");
  });
});
