import assert from "node:assert/strict";
import { setRequestTraceManagedMcpFailure } from "../middleware/requestObservability";
import {
  ManagedMcpGatewayError,
  managedMcpFailureTraceAttrs,
  managedMcpOAuthStartError,
  startManagedMcpOAuth,
  validateManagedMcpEndpoint,
} from "./managedMcpGateway";
import { ManagedMcpOAuthProvider } from "./managedMcpOAuthProvider";

// managedMcpOAuthStartError (services/managedMcpGateway.ts): why starting a sign-in failed, by step.
// Each case runs the real SDK auth() against a fake provider that fails at one step, so the errors
// are the SDK's own, and checks the code, the cause and the trace attributes.

const ENDPOINT = "https://mcp.example.test/mcp";
const RESOURCE_METADATA = { resource: ENDPOINT, authorization_servers: ["https://accounts.example.test/mcp"] };
const AS_METADATA = {
  issuer: "https://accounts.example.test/mcp",
  authorization_endpoint: "https://accounts.example.test/oauth/authorize",
  token_endpoint: "https://accounts.example.test/oauth/token",
  registration_endpoint: "https://open.example.test/open-apis/app/v1/dcr",
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
};

type Answer = Response | Error;
type Answers = {
  resource?: () => Answer;
  authorizationServer?: () => Answer;
  registration?: () => Answer;
};

function fakeProvider(answers: Answers): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    // As createSafeFetch does before any request.
    const url = validateManagedMcpEndpoint(input instanceof Request ? input.url : input.toString());
    const answer = (fn: (() => Answer) | undefined, fallback: () => Answer) => {
      const result = (fn ?? fallback)();
      if (result instanceof Error) throw result;
      return result;
    };
    if (url.hostname === "mcp.example.test" && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return answer(answers.resource, () => Response.json(RESOURCE_METADATA));
    }
    if (url.hostname === "accounts.example.test" && url.pathname.startsWith("/.well-known/")) {
      return answer(answers.authorizationServer, () => Response.json(AS_METADATA));
    }
    if (init?.method === "POST" && url.hostname === "open.example.test" && url.pathname === "/open-apis/app/v1/dcr") {
      return answer(answers.registration, () => Response.json({ client_id: "registered-client", redirect_uris: ["https://raft.example.test/api/mcp/oauth/callback"] }, { status: 201 }));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function provider(): ManagedMcpOAuthProvider {
  return new ManagedMcpOAuthProvider({ redirectUrl: "https://raft.example.test/api/mcp/oauth/callback" }, async () => {}, "fixed-state");
}

async function startFailure(answers: Answers, using: ManagedMcpOAuthProvider = provider()): Promise<ManagedMcpGatewayError> {
  try {
    await startManagedMcpOAuth(ENDPOINT, using, fakeProvider(answers));
  } catch (error) {
    assert.ok(error instanceof ManagedMcpGatewayError, String(error));
    return error;
  }
  return assert.fail("the sign-in start must fail");
}

function networkError(code: string): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${code}`), { code }) });
}

test("a healthy provider still starts (the observer passes every request through)", async () => {
  assert.equal(await startManagedMcpOAuth(ENDPOINT, provider(), fakeProvider({})), "REDIRECT");
});

test("registration refused with an RFC 7591 code the SDK does not know keeps that code", async () => {
  const error = await startFailure({
    registration: () => Response.json({ error: "invalid_redirect_uri", error_description: "redirect_uri is invalid" }, { status: 400 }),
  });
  assert.equal(error.code, "managed_mcp_oauth_registration_rejected");
  assert.match(error.message, /invalid_redirect_uri/u);
  assert.doesNotMatch(error.message, /redirect_uri is invalid/u, "the provider's own description is not echoed");
  assert.ok(error.cause instanceof Error, "the SDK's error is kept as the cause");
  assert.deepEqual(managedMcpFailureTraceAttrs(error), {
    mcp_oauth_step: "registration",
    mcp_oauth_upstream_host: "open.example.test",
    mcp_oauth_upstream_status: 400,
    mcp_oauth_upstream_error: "invalid_redirect_uri",
    // The SDK maps a code it does not know to its fallback ServerError.
    mcp_cause_class: "ServerError",
    mcp_cause_oauth_error: "server_error",
  });
});

test("registration refused with a standard code, an unknown code, or no OAuth body", async () => {
  const metadata = await startFailure({ registration: () => Response.json({ error: "invalid_client_metadata" }, { status: 400 }) });
  assert.equal(metadata.code, "managed_mcp_oauth_registration_rejected");
  assert.equal(metadata.oauthStart?.oauthError, "invalid_client_metadata");

  const unknown = await startFailure({ registration: () => Response.json({ error: "feishu_secret_detail_123" }, { status: 400 }) });
  assert.equal(unknown.oauthStart?.oauthError, "oauth_error", "a code off the list is not recorded raw");

  const html = await startFailure({ registration: () => new Response("<html>forbidden</html>", { status: 403 }) });
  assert.equal(html.code, "managed_mcp_oauth_registration_rejected");
  assert.match(html.message, /HTTP 403/u);
  assert.equal(html.oauthStart?.oauthError, undefined);
  assert.equal(html.oauthStart?.status, 403);

  const server = await startFailure({ registration: () => new Response("upstream down", { status: 503 }) });
  assert.equal(server.code, "managed_mcp_oauth_registration_rejected");
  assert.equal(managedMcpFailureTraceAttrs(server).mcp_oauth_upstream_status, 503);
});

test("a registration answer Raft cannot read is a refused registration, not unreachable", async () => {
  const error = await startFailure({ registration: () => Response.json({ not_a_client: true }, { status: 201 }) });
  assert.equal(error.code, "managed_mcp_oauth_registration_rejected");
  assert.equal(error.oauthStart?.step, "registration");
});

test("no registration endpoint is the existing 'registration unsupported' code, now with its cause", async () => {
  const { registration_endpoint: _omit, ...noRegistration } = AS_METADATA;
  const error = await startFailure({ authorizationServer: () => Response.json(noRegistration) });
  assert.equal(error.code, "managed_mcp_oauth_client_registration_unsupported");
  assert.ok(error.cause instanceof Error);
  assert.equal(managedMcpFailureTraceAttrs(error).mcp_oauth_step, "registration");
});

test("authorization server metadata missing (every well-known URL 404) is a discovery failure", async () => {
  // The SDK then guesses POST /register on the authorization server's origin, which 404s too.
  const error = await startFailure({ authorizationServer: () => new Response("nope", { status: 404 }) });
  assert.equal(error.code, "managed_mcp_oauth_discovery_failed");
  const attrs = managedMcpFailureTraceAttrs(error);
  assert.equal(attrs.mcp_oauth_step, "discovery_authorization_server");
  assert.equal(attrs.mcp_oauth_upstream_host, "accounts.example.test");
  assert.equal(attrs.mcp_oauth_upstream_status, 404);
});

test("authorization server metadata 5xx or invalid JSON is a discovery failure with its status", async () => {
  const down = await startFailure({ authorizationServer: () => new Response("bad gateway", { status: 502 }) });
  assert.equal(down.code, "managed_mcp_oauth_discovery_failed");
  assert.match(down.message, /HTTP 502/u);
  assert.equal(managedMcpFailureTraceAttrs(down).mcp_oauth_upstream_status, 502);

  const invalid = await startFailure({ authorizationServer: () => Response.json({ issuer: 42 }) });
  assert.equal(invalid.code, "managed_mcp_oauth_discovery_failed");
  assert.equal(invalid.oauthStart?.step, "discovery_authorization_server");
});

test("resource metadata naming another resource is a discovery failure", async () => {
  const error = await startFailure({ resource: () => Response.json({ ...RESOURCE_METADATA, resource: "https://elsewhere.example.test/mcp" }) });
  assert.equal(error.code, "managed_mcp_oauth_discovery_failed");
  assert.equal(error.oauthStart?.step, "discovery_resource");
});

test("only a real network failure is unreachable, with the host and network code", async () => {
  // At registration: the SDK does not swallow it.
  const dcr = await startFailure({ registration: () => networkError("ECONNRESET") });
  assert.equal(dcr.code, "managed_mcp_unreachable");
  assert.deepEqual(
    { step: dcr.oauthStart?.step, host: dcr.oauthStart?.host, network: dcr.oauthStart?.networkCode },
    { step: "registration", host: "open.example.test", network: "ECONNRESET" },
  );
  assert.equal(managedMcpFailureTraceAttrs(dcr).mcp_cause_network_code, "ECONNRESET");

  // At discovery: the SDK swallows the TypeError and goes on to guess /register, which 404s; the
  // observed network failure is still what is reported.
  const discovery = await startFailure({ authorizationServer: () => networkError("ETIMEDOUT") });
  assert.equal(discovery.code, "managed_mcp_unreachable");
  assert.equal(discovery.oauthStart?.step, "discovery_authorization_server");
  assert.equal(discovery.oauthStart?.networkCode, "ETIMEDOUT");

  const tls = await startFailure({ registration: () => networkError("CERT_HAS_EXPIRED") });
  assert.equal(tls.code, "managed_mcp_unreachable");
  assert.equal(tls.oauthStart?.networkCode, "CERT_HAS_EXPIRED");
});

test("metadata pointing at a non-public or non-HTTPS address is a discovery failure, a blocked lookup stays blocked", async () => {
  const insecure = await startFailure({
    authorizationServer: () => Response.json({ ...AS_METADATA, registration_endpoint: "http://open.example.test/register" }),
  });
  assert.equal(insecure.code, "managed_mcp_oauth_discovery_failed");
  assert.equal(insecure.oauthStart?.step, "registration");
  assert.equal((insecure.cause as ManagedMcpGatewayError).code, "managed_mcp_endpoint_invalid");

  const refused = managedMcpOAuthStartError(
    new ManagedMcpGatewayError("MCP endpoint must be an HTTPS URL without credentials or a fragment", "managed_mcp_endpoint_invalid"),
  );
  assert.equal(refused.code, "managed_mcp_oauth_setup_failed", "without the observed request it is not attributed to a step");

  const policy = new ManagedMcpGatewayError("x", "managed_mcp_endpoint_invalid");
  const attributed = managedMcpOAuthStartError(policy, [{ step: "registration", host: "open.example.test", refusedByPolicy: true, error: policy }]);
  assert.equal(attributed.code, "managed_mcp_oauth_discovery_failed");

  const blocked = new ManagedMcpGatewayError("blocked", "managed_mcp_endpoint_blocked");
  assert.equal(managedMcpOAuthStartError(blocked), blocked);
});

test("an authorization request Raft cannot build (no PKCE S256) is a setup failure at the authorization step", async () => {
  const error = await startFailure({ authorizationServer: () => Response.json({ ...AS_METADATA, code_challenge_methods_supported: ["plain"] }) });
  assert.equal(error.code, "managed_mcp_oauth_setup_failed");
  assert.equal(error.oauthStart?.step, "authorization");
});

test("errors from outside auth()'s requests are a setup failure, never unreachable", () => {
  const error = managedMcpOAuthStartError(new Error("disk full"));
  assert.equal(error.code, "managed_mcp_oauth_setup_failed");
  assert.equal(error.oauthStart?.step, "unknown");
  assert.equal(managedMcpOAuthStartError(new Error("HTTP 500 trying to load well-known OAuth metadata")).code, "managed_mcp_oauth_discovery_failed");
});

test("the request span keeps only the listed mcp_* attributes", () => {
  const res = { locals: {} as Record<string, unknown> };
  setRequestTraceManagedMcpFailure(res, { mcp_oauth_step: "registration", mcp_oauth_upstream_status: 400, mcp_upstream_url: "https://x.test/?q=secret", url: "https://x.test/" });
  assert.deepEqual(res.locals.traceManagedMcpFailure, { mcp_oauth_step: "registration", mcp_oauth_upstream_status: 400 });
  const empty = { locals: {} as Record<string, unknown> };
  setRequestTraceManagedMcpFailure(empty, {});
  assert.equal(empty.locals.traceManagedMcpFailure, undefined);
});

test("a refused registration after cached discovery (a retry on an existing Connection) is still a refused registration", async () => {
  const cached = new ManagedMcpOAuthProvider({
    redirectUrl: "https://raft.example.test/api/mcp/oauth/callback",
    discoveryState: {
      authorizationServerUrl: "https://accounts.example.test/mcp",
      resourceMetadata: RESOURCE_METADATA,
      authorizationServerMetadata: AS_METADATA,
    },
  }, async () => {}, "fixed-state");
  const error = await startFailure({ registration: () => new Response("<html>no</html>", { status: 403 }) }, cached);
  assert.equal(error.code, "managed_mcp_oauth_registration_rejected");
  assert.equal(error.oauthStart?.step, "registration");
  assert.equal(error.oauthStart?.status, 403);
});

test("a connection cut while the SDK reads a body is unreachable, with the network code", async () => {
  const cut = () => new Response(new ReadableStream({
    start(controller) {
      controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }));
    },
  }), { status: 201, headers: { "content-type": "application/json" } });
  const error = await startFailure({ registration: cut });
  assert.equal(error.code, "managed_mcp_unreachable");
  assert.equal(error.oauthStart?.step, "registration");
  assert.equal(error.oauthStart?.networkCode, "UND_ERR_SOCKET");
  assert.equal(managedMcpFailureTraceAttrs(error).mcp_timed_out, undefined, "a start failure has no request-wide timeout");
});

test("a redirect Raft refuses to follow is the step's failure, not unreachable", async () => {
  // undici's rejection under createSafeFetch's `redirect: "error"`.
  const redirect = () => new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
  const dcr = await startFailure({ registration: redirect });
  assert.equal(dcr.code, "managed_mcp_oauth_registration_rejected");
  assert.equal(managedMcpFailureTraceAttrs(dcr).mcp_oauth_upstream_redirected, true);
  // In discovery the SDK skips past it and guesses /register, which 404s.
  const metadata = await startFailure({ authorizationServer: redirect });
  assert.equal(metadata.code, "managed_mcp_oauth_discovery_failed");
  assert.equal(metadata.oauthStart?.step, "discovery_authorization_server");
});

test("Raft's own refusal raised inside auth() (the Connection changed under the lease) is passed on as it is", async () => {
  const refusal = Object.assign(new Error("MCP OAuth connection changed"), { code: "managed_mcp_oauth_persist_failed" });
  let saves = 0;
  const failing = new ManagedMcpOAuthProvider({ redirectUrl: "https://raft.example.test/api/mcp/oauth/callback" }, async () => {
    saves += 1;
    // The first save is the discovery state; the second the registered client.
    if (saves === 2) throw refusal;
  }, "fixed-state");
  await assert.rejects(startManagedMcpOAuth(ENDPOINT, failing, fakeProvider({})), (error: unknown) => error === refusal);
});
