/// <reference path="../../../web/src/vite-env.d.ts" />
import { createApiTest } from "../test/integration/apiTest";

import assert from "node:assert/strict";

import argon2 from "argon2";
import axios from "../../../web/node_modules/axios/index";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { featureFlags, sessionFamilies, users } from "../db/schema";
import { verifyToken } from "../middleware/auth";
import { FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY } from "../services/featureFlagService";
import { refreshTokensWithDedupe } from "../../../web/src/utils/refreshCoordinator";
import { waitForRequestSpans } from "../test/handlerTraceEvents";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type StubStore = Record<string, string>;

function stubLocalStorage(initial: StubStore): { restore: () => void } {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store: StubStore = { ...initial };
  const stub: Storage = {
    get length() {
      return Object.keys(store).length;
    },
    clear: () => {
      for (const key of Object.keys(store)) delete store[key];
    },
    getItem: (key) => store[key] ?? null,
    key: (index) => Object.keys(store)[index] ?? null,
    removeItem: (key) => {
      delete store[key];
    },
    setItem: (key, value) => {
      store[key] = value;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: stub,
  });
  return {
    restore: () => {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else Reflect.deleteProperty(globalThis, "localStorage");
    },
  };
}

test("one generated attempt id traverses the production browser request and server refresh trace", async ({ app }) => {

  const originalBaseUrl = axios.defaults.baseURL;
  const originalGetRandomValues = globalThis.crypto.getRandomValues;
  let localStorageStub: { restore: () => void } | undefined;

  try {
    await getDb().insert(users).values({
      email: "refresh-attempt-route@slock.test",
      name: "Refresh Attempt Route",
      displayName: "Refresh Attempt Route",
      passwordHash: await argon2.hash("password123"),
      emailVerified: true,
    });
    const login = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "refresh-attempt-route@slock.test",
        password: "password123",
      }),
    });
    assert.equal(login.status, 200);
    const tokens = await login.json() as { accessToken: string; refreshToken: string };

    const sink = new MemoryTraceSink();
    app.app.set("serverTracer", new BasicTracer({ sink }));
    localStorageStub = stubLocalStorage({
      slock_access_token: tokens.accessToken,
      slock_refresh_token: tokens.refreshToken,
    });
    Object.defineProperty(globalThis.crypto, "getRandomValues", {
      configurable: true,
      value: <T extends ArrayBufferView | null>(array: T): T => {
        if (array instanceof Uint8Array) array.fill(0xab);
        return array;
      },
    });
    axios.defaults.baseURL = app.baseUrl;

    await refreshTokensWithDedupe();

    const refreshEvents = await waitForRequestSpans(() => sink.getAllSpans()
      .flatMap((span) => span.events)
      .filter((event) => event.name === "auth.refresh.completed"));
    assert.equal(refreshEvents.length, 1);
    assert.equal(
      refreshEvents[0]?.attrs?.auth_refresh_attempt_id,
      "arf_abababababababab",
    );
    const refreshSpan = sink.getAllSpans().find((span) =>
      span.name === "server.http.request" && span.attrs?.route_pattern === "/api/auth/refresh");
    assert.equal(refreshSpan?.attrs?.access_token_ttl_seconds, 900);
  } finally {
    axios.defaults.baseURL = originalBaseUrl;
    Object.defineProperty(globalThis.crypto, "getRandomValues", {
      configurable: true,
      value: originalGetRandomValues,
    });
    localStorageStub?.restore();
    await app.close();
  }
});

test("desktop_app sessions get 24h on login and refresh, while mobile/web/unknown sessions stay 15m even if refresh spoofs desktop_app", async ({ app }) => {
  try {
    await getDb().insert(users).values({
      email: "ttl-span-route@slock.test",
      name: "TTL Span Route",
      displayName: "TTL Span Route",
      passwordHash: await argon2.hash("password123"),
      emailVerified: true,
    });

    const sink = new MemoryTraceSink();
    app.app.set("serverTracer", new BasicTracer({ sink }));

    const loginAs = async (platform: string | null) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (platform) headers["X-Raft-Client-Platform"] = platform;
      const res = await fetch(`${app.baseUrl}/api/auth/login`, {
        method: "POST",
        headers,
        body: JSON.stringify({ email: "ttl-span-route@slock.test", password: "password123" }),
      });
      assert.equal(res.status, 200);
      return await res.json() as { accessToken: string; refreshToken: string };
    };

    const refreshAs = async (refreshToken: string, platform: string | null) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (platform) headers["X-Raft-Client-Platform"] = platform;
      const res = await fetch(`${app.baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers,
        body: JSON.stringify({ refreshToken }),
      });
      assert.equal(res.status, 200);
      return await res.json() as { accessToken: string; refreshToken: string };
    };

    const ttlOf = (accessToken: string) => {
      const claims = verifyToken(accessToken);
      return (claims.exp ?? 0) - (claims.iat ?? 0);
    };

    // 1. Flag absent -> even desktop_app stays at 15m (900s).
    const desktopBeforeFlag = await loginAs("desktop_app");
    assert.equal(ttlOf(desktopBeforeFlag.accessToken), 900);

    // 2. Enable 24h flag.
    await getDb().insert(featureFlags).values({
      key: FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY,
      randomizationUnit: "user",
      defaultEnabled: true,
      defaultVariant: "24h",
      salt: "ttl-span-test",
    });

    // Existing desktop_app session rotates into 24h even if refresh omits the platform header.
    const desktopRefreshed = await refreshAs(desktopBeforeFlag.refreshToken, null);
    assert.equal(ttlOf(desktopRefreshed.accessToken), 86_400);

    // New desktop_app login gets 24h immediately.
    const desktopAfterFlag = await loginAs("desktop_app");
    assert.equal(ttlOf(desktopAfterFlag.accessToken), 86_400);

    // 3. Mobile (ios, android), web (browser), and unknown (no header -> NULL) logins
    //    MUST stay at 15m AND MUST STILL get 15m when refreshing with X-Raft-Client-Platform: desktop_app.
    const nonDesktopSecrets: string[] = [];
    for (const originPlatform of ["ios", "android", "browser", null] as const) {
      const signedIn = await loginAs(originPlatform);
      assert.equal(ttlOf(signedIn.accessToken), 900, `login as ${String(originPlatform)} must stay 15m`);
      const familyId = verifyToken(signedIn.accessToken).familyId!;

      const spoofedRefresh = await refreshAs(signedIn.refreshToken, "desktop_app");
      assert.equal(
        ttlOf(spoofedRefresh.accessToken),
        900,
        `refreshing ${String(originPlatform)} session with spoofed desktop_app header must still stay 15m`,
      );

      // Verify DB immutability: display client_platform updated, immutable issued_client_platform did NOT.
      const [family] = await getDb()
        .select({
          clientPlatform: sessionFamilies.clientPlatform,
          issuedClientPlatform: sessionFamilies.issuedClientPlatform,
        })
        .from(sessionFamilies)
        .where(eq(sessionFamilies.id, familyId));
      assert.equal(family?.clientPlatform, "desktop_app");
      assert.equal(family?.issuedClientPlatform, originPlatform);

      nonDesktopSecrets.push(signedIn.accessToken, signedIn.refreshToken, spoofedRefresh.accessToken, spoofedRefresh.refreshToken);
    }

    const spans = await waitForRequestSpans(() =>
      sink.getAllSpans().filter((span) => span.name === "server.http.request"),
    );
    const loginSpans = spans.filter((span) => span.attrs?.route_pattern === "/api/auth/login");
    const refreshSpans = spans.filter((span) => span.attrs?.route_pattern === "/api/auth/refresh");
    assert.equal(loginSpans.length, 6);
    assert.equal(refreshSpans.length, 5);

    assert.deepEqual(
      loginSpans.map((span) => span.attrs?.access_token_ttl_seconds),
      [900, 86_400, 900, 900, 900, 900],
    );
    assert.deepEqual(
      loginSpans.map((span) => span.events.find((e) => e.name === "auth.session.issued")?.attrs?.access_token_ttl_seconds),
      [900, 86_400, 900, 900, 900, 900],
    );
    assert.deepEqual(
      refreshSpans.map((span) => span.attrs?.access_token_ttl_seconds),
      [86_400, 900, 900, 900, 900],
    );
    assert.equal(
      refreshSpans.every((span) => span.events.some((e) => e.name === "auth.refresh.completed" && e.attrs?.outcome === "rotated")),
      true,
    );

    const serialized = JSON.stringify(spans);
    for (const secret of [
      desktopBeforeFlag.accessToken,
      desktopBeforeFlag.refreshToken,
      desktopRefreshed.accessToken,
      desktopRefreshed.refreshToken,
      desktopAfterFlag.accessToken,
      desktopAfterFlag.refreshToken,
      ...nonDesktopSecrets,
    ]) {
      assert.equal(serialized.includes(secret), false);
    }
    assert.equal(serialized.includes("eyJhbGci"), false);
  } finally {
    await app.close();
  }
});
