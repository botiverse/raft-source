import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { dbTest } from "../test/integration/dbTest";
import { featureFlags, sessionFamilies, sessions } from "../db/schema";
import {
  __setAccessTokenTtlCacheTtlForTest,
  clampAccessTokenTtlSeconds,
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  FULL_SESSION_ACCESS_TOKEN_TTL_ENV,
  isAccessTokenWithinActiveTtlWindow,
  MAX_FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS,
  parseAccessTokenTtlSeconds,
  resolveFullSessionAccessTokenTtlSeconds,
  RETIREMENT_ACCESS_TOKEN_MAX_AGE_SECONDS,
} from "./accessTokenTtlConfig";
import { forgetCachedFlags } from "./featureFlagReadCache";
import { FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY } from "./featureFlagService";
import {
  issueAccessTokenForSession,
  issueAccessTokenForSessionWithTtl,
  requireRetirementAuth,
  verifyActiveAccessTokenWithAccount,
  verifyToken,
} from "../middleware/auth";
import {
  __resetSessionFamilyActivityThrottleForTest,
  createSession,
  recordSessionFamilyActivity,
  refreshSessionWithTrace,
} from "./sessionService";
import { proofForDeviceLogin } from "./sessionIssueGate";
import { signInForTest } from "../test/integration/credentials";

test("parseAccessTokenTtlSeconds accepts bounded named and numeric values and fails closed on invalid inputs", () => {
  assert.equal(parseAccessTokenTtlSeconds("15m"), 900);
  assert.equal(parseAccessTokenTtlSeconds("1h"), 3600);
  assert.equal(parseAccessTokenTtlSeconds(" 24H "), 86400);
  assert.equal(parseAccessTokenTtlSeconds("7200"), 7200);

  for (const invalid of [null, undefined, "", "  ", "10m", "899", "86401", "7d", "24h1m", "3600.5", "-900", "abc"]) {
    assert.equal(parseAccessTokenTtlSeconds(invalid), null, `expected null for ${String(invalid)}`);
  }
});

test("clampAccessTokenTtlSeconds never exceeds 24h or the backing session expiry", () => {
  const nowMs = Date.UTC(2026, 10, 26, 6, 0, 0, 500);
  const nowSec = Math.floor(nowMs / 1000);

  assert.equal(clampAccessTokenTtlSeconds(999_999, undefined, nowMs), MAX_FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS);

  const soonExpiry = new Date((nowSec + 180) * 1000 + 200);
  const clamped = clampAccessTokenTtlSeconds(86400, soonExpiry, nowMs);
  assert.equal(clamped, 180);
  assert.ok(nowSec + clamped <= Math.floor(soonExpiry.getTime() / 1000));

  const farExpiry = new Date((nowSec + 30 * 86400) * 1000);
  assert.equal(clampAccessTokenTtlSeconds(86400, farExpiry, nowMs), 86400);
});

dbTest("resolveFullSessionAccessTokenTtlSeconds defaults to 15m, honors variants, and fails closed on kill switch / staging default-on", async ({ db, seed }) => {
  const human = await seed.human();
  const stagingDefaultOnEnv: NodeJS.ProcessEnv = {
    DEPLOYMENT_ENV: "staging",
    FEATURE_FLAGS_DEFAULT_ON: "true",
  };

  // Missing row stays 15m on managed cloud (staging / production) even if
  // FEATURE_FLAGS_DEFAULT_ON or FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS is set.
  assert.equal(
    await resolveFullSessionAccessTokenTtlSeconds(human.id, { executor: db, env: stagingDefaultOnEnv }),
    DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  );
  for (const managedDeployment of ["production", "PRODUCTION", "staging", "Staging", "release-qa", "RELEASE-QA"]) {
    assert.equal(
      await resolveFullSessionAccessTokenTtlSeconds(human.id, {
        executor: db,
        env: {
          DEPLOYMENT_ENV: managedDeployment,
          FEATURE_FLAGS_DEFAULT_ON: "true",
          [FULL_SESSION_ACCESS_TOKEN_TTL_ENV]: "24h",
        },
      }),
      DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
      `managed deployment ${managedDeployment} must ignore self-hosted env fallback on missing_flag`,
    );
  }
  // Missing row on self-hosted deployment (no managed DEPLOYMENT_ENV) uses bounded env value; invalid env fails closed to 15m.
  assert.equal(
    await resolveFullSessionAccessTokenTtlSeconds(human.id, {
      executor: db,
      env: { [FULL_SESSION_ACCESS_TOKEN_TTL_ENV]: "4h" },
    }),
    4 * 3600,
  );
  assert.equal(
    await resolveFullSessionAccessTokenTtlSeconds(human.id, {
      executor: db,
      env: { DEPLOYMENT_ENV: "self-hosted", [FULL_SESSION_ACCESS_TOKEN_TTL_ENV]: "6h" },
    }),
    6 * 3600,
  );
  assert.equal(
    await resolveFullSessionAccessTokenTtlSeconds(human.id, {
      executor: db,
      env: { [FULL_SESSION_ACCESS_TOKEN_TTL_ENV]: "7d" },
    }),
    DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  );

  // Enabled flag row with no variant -> 24h.
  await db.insert(featureFlags).values({
    key: FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY,
    randomizationUnit: "user",
    defaultEnabled: true,
    defaultVariant: null,
    salt: "ttl-test",
  });
  assert.equal(
    await resolveFullSessionAccessTokenTtlSeconds(human.id, { executor: db, env: {} }),
    24 * 3600,
  );

  // Explicit bounded variant -> honors variant.
  await db.update(featureFlags)
    .set({ defaultVariant: "12h" })
    .where(eq(featureFlags.key, FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY));
  assert.equal(
    await resolveFullSessionAccessTokenTtlSeconds(human.id, { executor: db, env: {} }),
    12 * 3600,
  );

  // Unrecognized/out-of-range variant -> fails closed to 15m.
  await db.update(featureFlags)
    .set({ defaultVariant: "48h" })
    .where(eq(featureFlags.key, FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY));
  assert.equal(
    await resolveFullSessionAccessTokenTtlSeconds(human.id, { executor: db, env: {} }),
    DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  );

  // Kill switch overrides even an explicit env setting and reverts immediately to 15m.
  await db.update(featureFlags)
    .set({ defaultVariant: "24h", killSwitch: true })
    .where(eq(featureFlags.key, FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY));
  assert.equal(
    await resolveFullSessionAccessTokenTtlSeconds(human.id, {
      executor: db,
      env: { [FULL_SESSION_ACCESS_TOKEN_TTL_ENV]: "24h" },
    }),
    DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  );

  // Explicitly disabled flag overrides env too.
  await db.update(featureFlags)
    .set({ killSwitch: false, enabled: false })
    .where(eq(featureFlags.key, FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY));
  assert.equal(
    await resolveFullSessionAccessTokenTtlSeconds(human.id, {
      executor: db,
      env: { [FULL_SESSION_ACCESS_TOKEN_TTL_ENV]: "24h" },
    }),
    DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  );
});

dbTest("issueAccessTokenForSession extends only full desktop_app sessions, clamps to session expiry, and pins mobile/web/null/device sessions to 15m", async ({ db, seed }) => {
  process.env.JWT_SECRET = "test-jwt-secret";
  const human = await seed.human();
  await db.insert(featureFlags).values({
    key: FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY,
    randomizationUnit: "user",
    defaultEnabled: true,
    defaultVariant: "24h",
    salt: "ttl-scope-test",
  });

  const fullSession = await signInForTest(human.id);
  const fullIssued = await issueAccessTokenForSessionWithTtl(
    {
      userId: human.id,
      familyId: fullSession.familyId,
      scope: "full",
      issuedClientPlatform: "desktop_app",
      sessionExpiresAt: fullSession.expiresAt,
    },
    { executor: db, env: {} },
  );
  const fullClaims = verifyToken(fullIssued.accessToken);
  assert.equal(fullIssued.ttlSeconds, 24 * 3600);
  assert.equal((fullClaims.exp ?? 0) - (fullClaims.iat ?? 0), fullIssued.ttlSeconds);

  // Mobile, web, and legacy/unknown (null) full sessions stay pinned to 15m even when the flag is enabled at 24h.
  for (const nonDesktopPlatform of ["ios", "android", "harmonyos", "browser", "pwa", null] as const) {
    const issued = await issueAccessTokenForSessionWithTtl(
      {
        userId: human.id,
        familyId: fullSession.familyId,
        scope: "full",
        issuedClientPlatform: nonDesktopPlatform,
        sessionExpiresAt: fullSession.expiresAt,
      },
      { executor: db, env: {} },
    );
    const claims = verifyToken(issued.accessToken);
    assert.equal(issued.ttlSeconds, DEFAULT_ACCESS_TOKEN_TTL_SECONDS, `platform=${String(nonDesktopPlatform)} must stay 15m`);
    assert.equal((claims.exp ?? 0) - (claims.iat ?? 0), DEFAULT_ACCESS_TOKEN_TTL_SECONDS);
  }

  // Near-expiry full desktop_app session clamps exp within sessions.expiresAt and reports the exact clamped ttlSeconds.
  const nearExpiry = new Date(Date.now() + 5 * 60_000);
  const clampedIssued = await issueAccessTokenForSessionWithTtl(
    {
      userId: human.id,
      familyId: fullSession.familyId,
      scope: "full",
      issuedClientPlatform: "desktop_app",
      sessionExpiresAt: nearExpiry,
    },
    { executor: db, env: {} },
  );
  const clampedClaims = verifyToken(clampedIssued.accessToken);
  assert.ok((clampedClaims.exp ?? 0) <= Math.floor(nearExpiry.getTime() / 1000));
  assert.ok((clampedClaims.exp ?? 0) - (clampedClaims.iat ?? 0) <= 5 * 60);
  assert.equal(clampedIssued.ttlSeconds, (clampedClaims.exp ?? 0) - (clampedClaims.iat ?? 0));

  // Device session returns scope="device" and stays pinned to 15m even if issuedClientPlatform were desktop_app.
  const deviceSession = await createSession(
    await proofForDeviceLogin(human.id, fullSession.familyId),
    undefined,
    { scope: "device" },
  );
  assert.equal(deviceSession.scope, "device");
  const deviceIssued = await issueAccessTokenForSessionWithTtl(
    {
      userId: human.id,
      familyId: deviceSession.familyId,
      scope: deviceSession.scope,
      issuedClientPlatform: "desktop_app",
      sessionExpiresAt: deviceSession.expiresAt,
    },
    { executor: db, env: {} },
  );
  const deviceClaims = verifyToken(deviceIssued.accessToken);
  assert.equal(deviceIssued.ttlSeconds, DEFAULT_ACCESS_TOKEN_TTL_SECONDS);
  assert.equal((deviceClaims.exp ?? 0) - (deviceClaims.iat ?? 0), DEFAULT_ACCESS_TOKEN_TTL_SECONDS);
  assert.equal(
    verifyToken(
      await issueAccessTokenForSession(
        {
          userId: human.id,
          familyId: deviceSession.familyId,
          scope: deviceSession.scope,
          issuedClientPlatform: null,
          sessionExpiresAt: deviceSession.expiresAt,
        },
        { executor: db, env: {} },
      ),
    ).exp! - verifyToken(deviceIssued.accessToken).iat! >= DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
    true,
  );

  // Refresh rotation & durable replay propagate scope and immutable issuedClientPlatform accurately.
  await db.update(sessionFamilies)
    .set({ issuedClientPlatform: "desktop_app" })
    .where(eq(sessionFamilies.id, fullSession.familyId));
  const fullRotated = await refreshSessionWithTrace(fullSession.refreshToken, {
    attemptId: "arf_1111111111111111",
    installationId: "ari_11111111111111111111111111111111",
  });
  assert.equal(fullRotated.refreshed?.scope, "full");
  assert.equal(fullRotated.refreshed?.issuedClientPlatform, "desktop_app");
  const fullReplayed = await refreshSessionWithTrace(fullSession.refreshToken, {
    attemptId: "arf_1111111111111111",
    installationId: "ari_11111111111111111111111111111111",
  });
  assert.equal(fullReplayed.refreshed?.replayedRotation, true);
  assert.equal(fullReplayed.refreshed?.scope, "full");
  assert.equal(fullReplayed.refreshed?.issuedClientPlatform, "desktop_app");

  const deviceRotated = await refreshSessionWithTrace(deviceSession.refreshToken, {
    attemptId: "arf_2222222222222222",
    installationId: "ari_22222222222222222222222222222222",
  });
  assert.equal(deviceRotated.refreshed?.scope, "device");
  assert.equal(deviceRotated.refreshed?.issuedClientPlatform, null);
  const deviceReplayed = await refreshSessionWithTrace(deviceSession.refreshToken, {
    attemptId: "arf_2222222222222222",
    installationId: "ari_22222222222222222222222222222222",
  });
  assert.equal(deviceReplayed.refreshed?.replayedRotation, true);
  assert.equal(deviceReplayed.refreshed?.scope, "device");
  assert.equal(deviceReplayed.refreshed?.issuedClientPlatform, null);
});

dbTest("requireRetirementAuth rejects unexpired long-lived tokens whose iat is older than 15m", async ({ seed }) => {
  process.env.JWT_SECRET = "test-jwt-secret";
  const human = await seed.human();
  const session = await signInForTest(human.id);
  const nowSec = Math.floor(Date.now() / 1000);

  const callMiddleware = async (token: string) => {
    let statusCode: number | null = null;
    let nextCalled = false;
    const req: any = { headers: { authorization: `Bearer ${token}` } };
    const res: any = {
      status(code: number) { statusCode = code; return this; },
      json() { return this; },
    };
    await new Promise<void>((resolve) => {
      requireRetirementAuth(req, res, () => {
        nextCalled = true;
        resolve();
      });
      setTimeout(resolve, 50);
    });
    return { statusCode, nextCalled };
  };

  // Fresh 24h token -> allowed.
  const freshToken = jwt.sign(
    { sub: human.id, type: "access", familyId: session.familyId, iat: nowSec, exp: nowSec + 86400 },
    process.env.JWT_SECRET,
  );
  const freshRes = await callMiddleware(freshToken);
  assert.equal(freshRes.nextCalled, true);
  assert.equal(freshRes.statusCode, null);

  // Unexpired 24h token minted 16m ago -> rejected with 401.
  const staleToken = jwt.sign(
    {
      sub: human.id,
      type: "access",
      familyId: session.familyId,
      iat: nowSec - (RETIREMENT_ACCESS_TOKEN_MAX_AGE_SECONDS + 60),
      exp: nowSec + 86400,
    },
    process.env.JWT_SECRET,
  );
  const staleRes = await callMiddleware(staleToken);
  assert.equal(staleRes.nextCalled, false);
  assert.equal(staleRes.statusCode, 401);
});

dbTest("verifyActiveAccessTokenWithAccount throttles request-path last_active_at updates to 15m granularity", async ({ db, seed }) => {
  process.env.JWT_SECRET = "test-jwt-secret";
  __resetSessionFamilyActivityThrottleForTest();
  const human = await seed.human();
  const session = await signInForTest(human.id);
  const token = jwt.sign(
    { sub: human.id, type: "access", familyId: session.familyId },
    process.env.JWT_SECRET,
    { expiresIn: 86400 },
  );

  // Backdate last_active_at to 25 minutes ago so the next request should stamp it.
  const oldTime = new Date(Date.now() - 25 * 60_000);
  await db.update(sessionFamilies)
    .set({ lastActiveAt: oldTime })
    .where(eq(sessionFamilies.id, session.familyId));

  const verified = await verifyActiveAccessTokenWithAccount(token);
  assert.ok(verified);
  // Wait briefly for the fire-and-forget update to settle in pglite.
  await new Promise((resolve) => setTimeout(resolve, 40));

  const [afterFirst] = await db.select({ lastActiveAt: sessionFamilies.lastActiveAt })
    .from(sessionFamilies)
    .where(eq(sessionFamilies.id, session.familyId));
  assert.ok(afterFirst?.lastActiveAt);
  assert.ok(afterFirst.lastActiveAt.getTime() > oldTime.getTime() + 20 * 60_000);

  // Calling recordSessionFamilyActivity again 1 minute later must be throttled (no write).
  const firstStamp = afterFirst.lastActiveAt;
  await recordSessionFamilyActivity(session.familyId, firstStamp, firstStamp.getTime() + 60_000);
  const [afterSecond] = await db.select({ lastActiveAt: sessionFamilies.lastActiveAt })
    .from(sessionFamilies)
    .where(eq(sessionFamilies.id, session.familyId));
  assert.equal(afterSecond?.lastActiveAt?.getTime(), firstStamp.getTime());

  // 16 minutes later, it updates again.
  const laterMs = firstStamp.getTime() + 16 * 60_000;
  await recordSessionFamilyActivity(session.familyId, firstStamp, laterMs);
  const [afterThird] = await db.select({ lastActiveAt: sessionFamilies.lastActiveAt })
    .from(sessionFamilies)
    .where(eq(sessionFamilies.id, session.familyId));
  assert.equal(afterThird?.lastActiveAt?.getTime(), laterMs);
});

dbTest("verifyActiveAccessTokenWithAccount immediately rejects already-issued long tokens past 15m when the flag rolls back", async ({ db, seed }) => {
  process.env.JWT_SECRET = "test-jwt-secret";
  const human = await seed.human();
  const session = await signInForTest(human.id);
  const nowSec = Math.floor(Date.now() / 1000);

  // Mint an unexpired 24h token whose iat is 16 minutes ago.
  const agedLongToken = jwt.sign(
    {
      sub: human.id,
      type: "access",
      familyId: session.familyId,
      iat: nowSec - (DEFAULT_ACCESS_TOKEN_TTL_SECONDS + 60),
      exp: nowSec + 23 * 3600,
    },
    process.env.JWT_SECRET,
  );

  // Flag enabled at 24h -> aged long token is rejected while issuedClientPlatform is null/non-desktop,
  // and accepted once the family is a desktop_app session.
  await db.insert(featureFlags).values({
    key: FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY,
    randomizationUnit: "user",
    defaultEnabled: true,
    defaultVariant: "24h",
    salt: "ttl-rollback-test",
  });
  assert.equal(
    await verifyActiveAccessTokenWithAccount(agedLongToken),
    null,
    "aged 24h token on a session with NULL issuedClientPlatform must be rejected past 15m",
  );
  await db.update(sessionFamilies)
    .set({ issuedClientPlatform: "ios", clientPlatform: "desktop_app" })
    .where(eq(sessionFamilies.id, session.familyId));
  assert.equal(
    await verifyActiveAccessTokenWithAccount(agedLongToken),
    null,
    "aged 24h token on an ios session must be rejected past 15m even if display clientPlatform is desktop_app",
  );
  await db.update(sessionFamilies)
    .set({ issuedClientPlatform: "desktop_app" })
    .where(eq(sessionFamilies.id, session.familyId));
  assert.ok(await verifyActiveAccessTokenWithAccount(agedLongToken), "aged 24h token passes for desktop_app while flag is enabled at 24h");

  // Non-full scope or non-desktop platform is always rejected past 15m even while flag is enabled at 24h.
  assert.equal(
    await isAccessTokenWithinActiveTtlWindow(
      { iat: nowSec - (DEFAULT_ACCESS_TOKEN_TTL_SECONDS + 60), exp: nowSec + 23 * 3600 },
      "device",
      "desktop_app",
      human.id,
      { executor: db, env: {} },
    ),
    false,
  );
  assert.equal(
    await isAccessTokenWithinActiveTtlWindow(
      { iat: nowSec - (DEFAULT_ACCESS_TOKEN_TTL_SECONDS + 60), exp: nowSec + 23 * 3600 },
      "full",
      "browser",
      human.id,
      { executor: db, env: {} },
    ),
    false,
  );

  // Turn on cache, warm it with 24h, then flip kill_switch and trigger forgetCachedFlags.
  __setAccessTokenTtlCacheTtlForTest(30_000);
  try {
    assert.ok(await verifyActiveAccessTokenWithAccount(agedLongToken), "populates per-process TTL cache");

    await db.update(featureFlags)
      .set({ killSwitch: true })
      .where(eq(featureFlags.key, FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY));
    forgetCachedFlags([FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY]);

    assert.equal(
      await verifyActiveAccessTokenWithAccount(agedLongToken),
      null,
      "kill_switch + forgetCachedFlags immediately invalidates already-issued long tokens past 15m",
    );
    assert.ok(
      await verifyActiveAccessTokenWithAccount(agedLongToken, { allowExpiredRolloutWindow: true }),
      "logout opt-in still accepts the token signature so the user can revoke the session family",
    );
  } finally {
    __setAccessTokenTtlCacheTtlForTest(0);
  }

  // Fresh (<15m) long token still works during rollback until its 15m mark.
  const freshLongToken = jwt.sign(
    {
      sub: human.id,
      type: "access",
      familyId: session.familyId,
      iat: nowSec - 60,
      exp: nowSec + 24 * 3600,
    },
    process.env.JWT_SECRET,
  );
  assert.ok(await verifyActiveAccessTokenWithAccount(freshLongToken), "long token younger than 15m stays valid");
});
