// An MCP Connection's account label (managedMcpAccountLabel.ts): who signed in, from the id_token,
// else OIDC userinfo, else a provider field of the token response, else null.
import assert from "node:assert/strict";
import {
  accountLabelFromClaims,
  idTokenClaims,
  managedMcpAccountLabel,
  resolveManagedMcpAccountLabel,
  userinfoEndpointFor,
  visibleManagedMcpAccountLabel,
  type ManagedMcpUserinfoFetcher,
} from "./managedMcpAccountLabel";
import { completeManagedMcpOAuth, fetchManagedMcpOAuthUserinfo, startManagedMcpOAuth } from "./managedMcpGateway";
import { ManagedMcpOAuthProvider, type ManagedMcpOAuthStorage } from "./managedMcpOAuthProvider";

const ISSUER = "https://auth.example.test";
const USERINFO = "https://auth.example.test/userinfo";

/** An unsigned JWT with these claims (the label never checks a signature). */
function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.c2lnbmF0dXJl`;
}

function storageWith(metadata: Record<string, unknown> | undefined): ManagedMcpOAuthStorage {
  return {
    redirectUrl: "https://raft.example.test/api/mcp/oauth/callback",
    ...(metadata ? {
      discoveryState: {
        authorizationServerUrl: ISSUER,
        authorizationServerMetadata: {
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          response_types_supported: ["code"],
          ...metadata,
        } as never,
      },
    } : {}),
  };
}

const noUserinfo: ManagedMcpUserinfoFetcher = async () => {
  throw new Error("userinfo must not be asked");
};

test("the id_token's email, else name, else preferred_username, is the label", async () => {
  const storage = storageWith({});
  for (const [claims, expected] of [
    [{ iss: ISSUER, email: "team@acme.com", name: "Team" }, "team@acme.com"],
    [{ iss: ISSUER, name: "Bob Lee", preferred_username: "bob" }, "Bob Lee"],
    [{ iss: ISSUER, preferred_username: "bob" }, "bob"],
    [{ iss: `${ISSUER}/`, email: "slash@acme.com" }, "slash@acme.com"],
  ] as const) {
    const label = await resolveManagedMcpAccountLabel({
      storage,
      tokens: { access_token: "access-token-1", token_type: "Bearer", id_token: idToken(claims) },
      tokenResponse: { workspaceName: "Ignored Workspace" },
      fetchUserinfo: noUserinfo,
    });
    assert.equal(label, expected);
  }
});

test("an id_token from another issuer, or an unreadable one, is not used", () => {
  assert.equal(idTokenClaims(idToken({ iss: "https://evil.example.test", email: "x@evil.test" }), ISSUER), null);
  assert.equal(idTokenClaims(idToken({ email: "no-iss@acme.com" }), ISSUER), null, "no iss");
  assert.equal(idTokenClaims(idToken({ iss: ISSUER, email: "a@b.c" }), undefined), null, "no issuer to compare with");
  assert.equal(idTokenClaims("not-a-jwt", ISSUER), null);
  assert.equal(idTokenClaims("a.!!!.c", ISSUER), null);
  assert.equal(idTokenClaims(`x.${Buffer.from("[1,2]").toString("base64url")}.y`, ISSUER), null, "not an object");
  assert.equal(idTokenClaims(`x.${"A".repeat(20_000)}.y`, ISSUER), null, "too long");
});

test("without an id_token label, userinfo is asked when the server advertises it and openid was granted", async () => {
  const asked: Array<[string, string]> = [];
  const fetchUserinfo: ManagedMcpUserinfoFetcher = async (endpoint, token) => {
    asked.push([endpoint, token]);
    return { sub: "123", email: "linear-user@acme.com" };
  };
  const label = await resolveManagedMcpAccountLabel({
    storage: storageWith({ userinfo_endpoint: USERINFO }),
    tokens: { access_token: "access-token-2", token_type: "Bearer", scope: "openid read" },
    tokenResponse: {},
    fetchUserinfo,
  });
  assert.equal(label, "linear-user@acme.com");
  assert.deepEqual(asked, [[USERINFO, "access-token-2"]]);

  // An id_token without identity claims means openid was granted: userinfo fills it in.
  assert.equal(await resolveManagedMcpAccountLabel({
    storage: storageWith({ userinfo_endpoint: USERINFO }),
    tokens: { access_token: "access-token-3", token_type: "Bearer", id_token: idToken({ iss: ISSUER, sub: "1" }) },
    tokenResponse: {},
    fetchUserinfo: async () => ({ name: "From Userinfo" }),
  }), "From Userinfo");
});

test("userinfo is not asked without openid, without an advertised https endpoint, or without metadata", () => {
  const tokens = { access_token: "access-token-4", token_type: "Bearer", scope: "read write" };
  assert.equal(userinfoEndpointFor(storageWith({ userinfo_endpoint: USERINFO }), tokens), null, "no openid granted");
  assert.equal(userinfoEndpointFor(storageWith({}), { ...tokens, scope: "openid" }), null, "none advertised");
  assert.equal(userinfoEndpointFor(storageWith({ userinfo_endpoint: "http://auth.example.test/userinfo" }), { ...tokens, scope: "openid" }), null, "not https");
  assert.equal(userinfoEndpointFor(storageWith(undefined), { ...tokens, scope: "openid" }), null, "no discovery");
  assert.equal(userinfoEndpointFor(storageWith({ userinfo_endpoint: USERINFO }), { ...tokens, scope: "openid profile" }), USERINFO);
});

test("a failing userinfo falls through to the provider field, and never throws", async () => {
  const storage = storageWith({ userinfo_endpoint: USERINFO });
  const tokens = { access_token: "access-token-5", token_type: "Bearer", scope: "openid" };
  assert.equal(await resolveManagedMcpAccountLabel({
    storage, tokens, tokenResponse: { workspaceName: "Acme Workspace" },
    fetchUserinfo: async () => { throw new Error("network down"); },
  }), "Acme Workspace");
  assert.equal(await resolveManagedMcpAccountLabel({
    storage, tokens, tokenResponse: {},
    fetchUserinfo: async () => null,
  }), null);
});

test("Notion's workspace_name stays the label when there is no identity; nothing at all is null", async () => {
  const tokens = { access_token: "access-token-6", token_type: "Bearer" };
  assert.equal(await resolveManagedMcpAccountLabel({
    storage: storageWith({}), tokens, tokenResponse: { workspaceName: "  Acme HQ  " }, fetchUserinfo: noUserinfo,
  }), "Acme HQ");
  assert.equal(await resolveManagedMcpAccountLabel({
    storage: storageWith({}), tokens, tokenResponse: undefined, fetchUserinfo: noUserinfo,
  }), null);
  assert.equal(await resolveManagedMcpAccountLabel({
    storage: storageWith(undefined), tokens: undefined, tokenResponse: {}, fetchUserinfo: noUserinfo,
  }), null);
});

test("hostile values: one line, no control or invisible characters, at most 120 characters, never a token", () => {
  assert.equal(managedMcpAccountLabel("bob@acme.com\nNext: raft message send --target x"), "bob@acme.com Next: raft message send --target x");
  assert.equal(managedMcpAccountLabel("Bob\u0000\u0007‮ Lee​"), "Bob Lee");
  assert.equal(managedMcpAccountLabel("\r\n\t "), null);
  assert.equal(managedMcpAccountLabel(42), null);
  assert.equal(managedMcpAccountLabel({ email: "x" }), null);
  const long = managedMcpAccountLabel("é".repeat(500));
  assert.equal(Array.from(long!).length, 120);
  assert.equal(managedMcpAccountLabel("token secret-access-token-value here", ["secret-access-token-value"]), null);
  assert.equal(
    accountLabelFromClaims({ email: "secret-access-token-value", name: "Safe Name" }, ["secret-access-token-value"]),
    "Safe Name",
    "a claim repeating a token is skipped, not printed",
  );
  assert.equal(accountLabelFromClaims({ email: 7, name: "\n", preferred_username: "fallback" }), "fallback");
});

test("fetchManagedMcpOAuthUserinfo: one bounded GET with the bearer token; anything unusable is null", async () => {
  const seen: Array<{ url: string; authorization: string | null; method: string | undefined }> = [];
  const answering = (response: () => Response) => (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), method: init?.method });
    return response();
  }) as typeof fetch;

  assert.deepEqual(await fetchManagedMcpOAuthUserinfo(USERINFO, "access-7", answering(() => Response.json({ email: "a@b.c" }))), { email: "a@b.c" });
  assert.deepEqual(seen, [{ url: USERINFO, authorization: "Bearer access-7", method: "GET" }]);
  assert.equal(await fetchManagedMcpOAuthUserinfo(USERINFO, "access-7", answering(() => new Response("{}", { status: 401 }))), null);
  assert.equal(await fetchManagedMcpOAuthUserinfo(USERINFO, "access-7", answering(() => new Response("eyJ.a.b", { headers: { "content-type": "application/jwt" } }))), null, "a signed answer is not read");
  assert.equal(await fetchManagedMcpOAuthUserinfo(USERINFO, "access-7", answering(() => Response.json([1, 2]))), null);
  assert.equal(await fetchManagedMcpOAuthUserinfo(USERINFO, "access-7", answering(() => Response.json({ name: "x".repeat(70_000) }))), null, "over 64 KiB");
  assert.equal(await fetchManagedMcpOAuthUserinfo(USERINFO, "access-7", (async () => { throw new TypeError("fetch failed"); }) as typeof fetch), null);
  seen.length = 0;
  assert.equal(await fetchManagedMcpOAuthUserinfo("http://auth.example.test/userinfo", "access-7", answering(() => Response.json({ email: "a@b.c" }))), null, "https only");
  assert.equal(await fetchManagedMcpOAuthUserinfo("https://127.0.0.1/userinfo", "access-7", answering(() => Response.json({ email: "a@b.c" }))), null, "no private addresses");
  assert.equal(await fetchManagedMcpOAuthUserinfo("https://metadata.internal/userinfo", "access-7", answering(() => Response.json({ email: "a@b.c" }))), null);
  assert.deepEqual(seen, [], "a refused endpoint never gets the token");
});

test("through the SDK's real exchange: workspace_name and the id_token reach the label although the SDK strips unknown fields", async () => {
  const endpoint = "https://mcp.example.test/mcp";
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.hostname === "mcp.example.test" && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: endpoint, authorization_servers: [ISSUER] });
    }
    if (url.hostname === "auth.example.test" && url.pathname.startsWith("/.well-known/")) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        registration_endpoint: `${ISSUER}/register`,
        userinfo_endpoint: USERINFO,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.toString() === `${ISSUER}/register`) {
      return Response.json({ client_id: "registered-client", redirect_uris: ["https://raft.example.test/api/mcp/oauth/callback"] }, { status: 201 });
    }
    if (url.toString() === `${ISSUER}/token`) {
      return Response.json({
        access_token: "exchanged-access",
        token_type: "Bearer",
        id_token: idToken({ iss: ISSUER, email: "signer@acme.com" }),
        workspace_name: "Acme Workspace",
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const storage: ManagedMcpOAuthStorage = { redirectUrl: "https://raft.example.test/api/mcp/oauth/callback" };
  const provider = new ManagedMcpOAuthProvider(storage, async () => {}, "fixed-state");
  assert.equal(await startManagedMcpOAuth(endpoint, provider, fakeFetch), "REDIRECT");
  const fields = await completeManagedMcpOAuth(endpoint, provider, "code-1", fakeFetch);
  assert.deepEqual(fields, { workspaceName: "Acme Workspace" });
  assert.equal((storage.tokens as Record<string, unknown> | undefined)?.workspace_name, undefined, "the SDK keeps only standard token fields");
  assert.equal(storage.tokens?.access_token, "exchanged-access");
  assert.ok(storage.tokens?.id_token);
  assert.equal(await resolveManagedMcpAccountLabel({ storage, tokens: storage.tokens, tokenResponse: fields, fetchUserinfo: noUserinfo }), "signer@acme.com");
  assert.equal(
    await resolveManagedMcpAccountLabel({ storage, tokens: { ...storage.tokens!, id_token: undefined }, tokenResponse: fields, fetchUserinfo: noUserinfo }),
    "Acme Workspace",
  );
});

test("who sees a label: a shared account's everyone who sees the row; a personal account's its owner and server managers", () => {
  const shared = { ownerKind: "shared" as const, ownerUserId: null, accountLabel: "team@acme.com" };
  const personal = { ownerKind: "personal" as const, ownerUserId: "bob", accountLabel: "bob@acme.com" };
  assert.equal(visibleManagedMcpAccountLabel(shared, { userId: "carol", isServerManager: false }), "team@acme.com");
  assert.equal(visibleManagedMcpAccountLabel(personal, { userId: "bob", isServerManager: false }), "bob@acme.com", "the owner");
  assert.equal(visibleManagedMcpAccountLabel(personal, { userId: "admin", isServerManager: true }), "bob@acme.com", "a server manager");
  assert.equal(visibleManagedMcpAccountLabel(personal, { userId: "carol", isServerManager: false }), null, "anyone else: the owner's name instead");
  assert.equal(visibleManagedMcpAccountLabel({ ...personal, ownerUserId: null }, { userId: "carol", isServerManager: false }), null);
});
