import assert from "node:assert/strict";
import { codexRealtimeIceServersTotal } from "../metrics";
import {
  fetchCloudflareTurnIceServers,
  hasTurnServer,
  normalizeIceServers,
  resolveCloudflareTurnConfig,
} from "./codexRealtimeIceServers";

async function counterValue(outcome: string, reason: string): Promise<number> {
  const metric = await codexRealtimeIceServersTotal.get();
  const sample = metric.values.find(
    (v) => v.labels.outcome === outcome && v.labels.reason === reason,
  );
  return sample?.value ?? 0;
}

test("resolveCloudflareTurnConfig distinguishes disabled, invalid, and configured states", () => {
  assert.deepEqual(resolveCloudflareTurnConfig({}), { kind: "disabled" });
  assert.deepEqual(resolveCloudflareTurnConfig({ CF_TURN_TOKEN_ID: "   ", CF_TURN_API_TOKEN: "\t" }), { kind: "disabled" });

  assert.deepEqual(resolveCloudflareTurnConfig({ CF_TURN_TOKEN_ID: "cf_turn_key_1" }), {
    kind: "invalid",
    missingOrInvalid: ["CF_TURN_API_TOKEN"],
  });
  assert.deepEqual(
    resolveCloudflareTurnConfig({ CF_TURN_TOKEN_ID: "bad/id", CF_TURN_API_TOKEN: "short" }),
    { kind: "invalid", missingOrInvalid: ["CF_TURN_TOKEN_ID", "CF_TURN_API_TOKEN"] },
  );
  assert.deepEqual(
    resolveCloudflareTurnConfig({
      CF_TURN_TOKEN_ID: "cf_turn_key_1",
      CF_TURN_API_TOKEN: "token with spaces 123456",
    }),
    { kind: "invalid", missingOrInvalid: ["CF_TURN_API_TOKEN"] },
  );

  assert.deepEqual(
    resolveCloudflareTurnConfig({
      CF_TURN_TOKEN_ID: "  cf_turn_key_1  ",
      CF_TURN_API_TOKEN: "  cf_secret_token_value_123456  ",
    }),
    {
      kind: "configured",
      tokenId: "cf_turn_key_1",
      apiToken: "cf_secret_token_value_123456",
    },
  );
});

test("normalizeIceServers enforces string[] urls and filters unsafe schemes", () => {
  const single = normalizeIceServers({
    urls: "turns:turn.cloudflare.com:443?transport=tcp",
    username: "u1",
    credential: "c1",
  });
  assert.deepEqual(single, [
    {
      urls: ["turns:turn.cloudflare.com:443?transport=tcp"],
      username: "u1",
      credential: "c1",
    },
  ]);
  assert.equal(hasTurnServer(single), true);

  const mixed = normalizeIceServers([
    {
      urls: [
        "stun:stun.cloudflare.com:3478",
        "http://evil.example/ssrf",
        "javascript:alert(1)",
        "turn:turn.cloudflare.com:3478?transport=udp",
        "turns:turn.cloudflare.com:443?transport=tcp\r\ninjected",
      ],
      username: "u2",
      credential: "c2",
    },
    { urls: ["https://not-ice.example"] },
    { urls: "stun:stun.cloudflare.com:3478" },
  ]);
  assert.deepEqual(mixed, [
    {
      urls: [
        "stun:stun.cloudflare.com:3478",
        "turn:turn.cloudflare.com:3478?transport=udp",
      ],
      username: "u2",
      credential: "c2",
    },
    {
      urls: ["stun:stun.cloudflare.com:3478"],
    },
  ]);
  assert.equal(hasTurnServer([{ urls: ["stun:stun.cloudflare.com:3478"] }]), false);
});

test("fetchCloudflareTurnIceServers mints 70m credentials with Bearer auth, returns conservative expiresAt, and records issued counter", async () => {
  const calls: Array<{ url: string; method: string; auth: string | null; redirect: RequestRedirect | undefined; body: unknown }> = [];
  const fixedNow = Date.parse("2026-12-10T07:00:00.000Z");
  const beforeIssued = await counterValue("issued", "cloudflare");

  const result = await fetchCloudflareTurnIceServers(
    {
      CF_TURN_TOKEN_ID: "turn_key_abc123",
      CF_TURN_API_TOKEN: "cf_live_api_token_secret_99999",
    },
    {
      now: () => fixedNow,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: headers.get("authorization"),
          redirect: init?.redirect,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(
          JSON.stringify({
            iceServers: {
              urls: [
                "stun:stun.cloudflare.com:3478",
                "turn:turn.cloudflare.com:3478?transport=udp",
                "turn:turn.cloudflare.com:3478?transport=tcp",
                "turns:turn.cloudflare.com:443?transport=tcp",
              ],
              username: "ephemeral-user-1",
              credential: "ephemeral-cred-1",
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    },
  );

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]!.url,
    "https://rtc.live.cloudflare.com/v1/turn/keys/turn_key_abc123/credentials/generate-ice-servers",
  );
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.auth, "Bearer cf_live_api_token_secret_99999");
  assert.equal(calls[0]!.redirect, "error");
  assert.deepEqual(calls[0]!.body, { ttl: 4200 });

  assert.deepEqual(result, {
    iceServers: [
      {
        urls: [
          "stun:stun.cloudflare.com:3478",
          "turn:turn.cloudflare.com:3478?transport=udp",
          "turn:turn.cloudflare.com:3478?transport=tcp",
          "turns:turn.cloudflare.com:443?transport=tcp",
        ],
        username: "ephemeral-user-1",
        credential: "ephemeral-cred-1",
      },
    ],
    expiresAt: "2026-12-10T08:10:00.000Z",
  });
  assert.equal(await counterValue("issued", "cloudflare"), beforeIssued + 1);
});

test("fetchCloudflareTurnIceServers degrades cleanly to empty list on unconfigured env, HTTP failure, or network timeout without leaking secrets", async () => {
  const beforeUnconfigured = await counterValue("degraded_empty", "unconfigured");
  const beforeHttpErr = await counterValue("degraded_empty", "upstream_http_error");
  const beforeFetchErr = await counterValue("degraded_empty", "fetch_error");
  // 1. Unconfigured -> no network call, empty list
  let networkCalled = false;
  const unconfigured = await fetchCloudflareTurnIceServers(
    {},
    {
      fetchImpl: (async () => {
        networkCalled = true;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    },
  );
  assert.equal(networkCalled, false);
  assert.deepEqual(unconfigured, { iceServers: [], expiresAt: null });

  // 2. Non-2xx -> degrades cleanly, never logs API token
  const secretToken = "cf_super_secret_token_must_never_log_1234";
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  try {
    const failed = await fetchCloudflareTurnIceServers(
      { CF_TURN_TOKEN_ID: "turn_key_1", CF_TURN_API_TOKEN: secretToken },
      {
        fetchImpl: (async () => new Response("upstream error", { status: 502 })) as typeof fetch,
      },
    );
    assert.deepEqual(failed, { iceServers: [], expiresAt: null });

    const thrown = await fetchCloudflareTurnIceServers(
      { CF_TURN_TOKEN_ID: "turn_key_1", CF_TURN_API_TOKEN: secretToken },
      {
        fetchImpl: (async () => {
          throw new Error("socket hang up");
        }) as typeof fetch,
      },
    );
    assert.deepEqual(thrown, { iceServers: [], expiresAt: null });

    // 3. STUN-only response -> expiresAt must be null (no TURN credentials issued)
    const stunOnly = await fetchCloudflareTurnIceServers(
      { CF_TURN_TOKEN_ID: "turn_key_1", CF_TURN_API_TOKEN: secretToken },
      {
        fetchImpl: (async () =>
          new Response(JSON.stringify({ iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] }), {
            status: 200,
          })) as typeof fetch,
      },
    );
    assert.deepEqual(stunOnly, {
      iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }],
      expiresAt: null,
    });
  } finally {
    console.warn = origWarn;
  }

  for (const line of warnings) {
    assert.ok(!line.includes(secretToken), `Secret token leaked into warning log: ${line}`);
  }
  assert.equal(await counterValue("degraded_empty", "unconfigured"), beforeUnconfigured + 1);
  assert.equal(await counterValue("degraded_empty", "upstream_http_error"), beforeHttpErr + 1);
  assert.equal(await counterValue("degraded_empty", "fetch_error"), beforeFetchErr + 1);
});
