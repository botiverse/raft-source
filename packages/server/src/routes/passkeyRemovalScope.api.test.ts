// Removing a passkey signs out only the sign-ins that used it (#718;
// secondFactor/passkeyManagement.ts removePasskey, sessionService
// webFamiliesThatUsedPasskey): signed in with it (`sign_in_passkey_id`), last
// stepped up with it (`step_up_passkey_id`), or "old" (created before the
// cut-off, sessionFamilyPasskeyIdsCutoff: when passkey-use recording reached
// this database, never before 2026-12-31; no sign-in passkey recorded) and
// verified with a passkey since it was registered; created_at and the
// recorded migration time are set explicitly, so the tests do not depend on
// today's date. The removing
// sign-in, device sign-ins (Computers, the raft CLI) and other people's
// sign-ins always stay. `signOutAll: true` keeps the old rule (every other
// own sign-in). Every passkey ceremony through the API is a real WebAuthn
// response from a software authenticator.
import assert from "node:assert/strict";
import { and, eq, sql } from "drizzle-orm";

import { getDb } from "../db/index";
import { integrationAuditEvents, passkeyUseIdsMigration, sessionFamilies, webauthnCredentials } from "../db/schema";
import { SESSION_FAMILY_PASSKEY_IDS_CUTOFF_FLOOR } from "../db/sessionFamilyPasskeyIds";
import { __setEmailDeliveryObserverForTests, type EmailDelivery } from "../services/emailService";
import { proofForAppLogin, proofForDeviceLogin } from "../services/sessionIssueGate";
import { createSession } from "../services/sessionService";
import { createApiTest } from "../test/integration/apiTest";
import { signInForTest, signInThroughSecondStepForTest } from "../test/integration/credentials";
import { enrollSecondFactor, totpCode, useTotpSecretKey } from "../test/integration/secondFactor";
import { SoftwareAuthenticator } from "../test/integration/softwareAuthenticator";

const test = createApiTest();
useTotpSecretKey();

const RP_ID = "raft.test";
const ORIGIN = "https://app.raft.test";
const ENV = {
  APP_URL: ORIGIN,
  WEBAUTHN_RP_ID: RP_ID,
  WEBAUTHN_ORIGINS: ORIGIN,
  AGENT_BOOTSTRAP_TOKEN_PEPPER: "passkey-removal-scope-test-pepper-0123456789",
} as const;
const previousEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
beforeAll(() => { Object.assign(process.env, ENV); });
afterAll(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type Json = Record<string, unknown>;
type Options = { challenge: string } & Json;
const BASE = "/api/auth/second-factor";

async function request(baseUrl: string, method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json().catch(() => null) as Json };
}
const post = (baseUrl: string, path: string, body: unknown, token?: string) => request(baseUrl, "POST", path, body, token);
const authenticator = () => new SoftwareAuthenticator(RP_ID, ORIGIN);

async function registerPasskey(baseUrl: string, token: string, device: SoftwareAuthenticator): Promise<string> {
  const options = await post(baseUrl, `${BASE}/passkeys/registration/options`, {}, token);
  assert.equal(options.status, 200, JSON.stringify(options.body));
  const res = await post(baseUrl, `${BASE}/passkeys/registration/verify`, { response: device.register(options.body.options as Options) }, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.body.passkey as Json).id as string;
}

async function stepUpWithPasskey(baseUrl: string, token: string, device: SoftwareAuthenticator) {
  const options = await post(baseUrl, `${BASE}/passkeys/assertion/options`, {}, token);
  assert.equal(options.status, 200, JSON.stringify(options.body));
  const res = await post(baseUrl, `${BASE}/step-up`, { webauthn: device.assert(options.body.options as Options) }, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

const DAY = 24 * 60 * 60 * 1000;

/** As if the migration that records passkey use (passkey_use_ids_migration) had run on this database at `ranAt`. */
async function setMigrationRanAt(ranAt: Date) {
  await getDb().update(passkeyUseIdsMigration).set({ ranAt });
}

async function setCreatedAt(familyId: string, createdAt: Date) {
  await getDb().update(sessionFamilies).set({ createdAt }).where(eq(sessionFamilies.id, familyId));
}

/**
 * Makes a family "old" (created before the cut-off) or new (after it), for a
 * database that upgraded before the floor: the cut-off is the floor.
 */
async function setCreated(familyId: string, when: "old" | "new") {
  await setMigrationRanAt(new Date(SESSION_FAMILY_PASSKEY_IDS_CUTOFF_FLOOR.getTime() - 30 * DAY));
  await setCreatedAt(familyId, new Date(SESSION_FAMILY_PASSKEY_IDS_CUTOFF_FLOOR.getTime() + (when === "old" ? -DAY : DAY)));
}

async function family(familyId: string) {
  const [row] = await getDb().select().from(sessionFamilies).where(eq(sessionFamilies.id, familyId));
  return row!;
}

async function removedAudit(userId: string) {
  const [event] = await getDb().select({ metadata: integrationAuditEvents.metadata }).from(integrationAuditEvents)
    .where(and(eq(integrationAuditEvents.actorId, userId), eq(integrationAuditEvents.eventType, "account.second_factor_passkey_removed")));
  return event?.metadata;
}

async function withEmails<T>(run: () => Promise<T>): Promise<{ result: T; deliveries: EmailDelivery[] }> {
  const deliveries: EmailDelivery[] = [];
  __setEmailDeliveryObserverForTests((delivery) => deliveries.push(delivery));
  try {
    return { result: await run(), deliveries };
  } finally {
    __setEmailDeliveryObserverForTests(null);
  }
}

function removedEmailText(deliveries: EmailDelivery[], to: string): string {
  const mail = deliveries.find((delivery) => delivery.to === to && delivery.subject.startsWith("A passkey was removed"));
  assert.ok(mail, "the passkey_removed email was sent");
  return mail.text ?? "";
}

/**
 * A person with passkeys A and B (registered while two-step verification was
 * off), then two-step verification on, and one sign-in of each kind.
 */
async function person(baseUrl: string, seed: { human(): Promise<{ id: string; email: string }> }) {
  const human = await seed.human();
  const setup = await signInForTest(human.id);
  const deviceA = authenticator();
  const deviceB = authenticator();
  const passkeyA = await registerPasskey(baseUrl, setup.token, deviceA);
  const passkeyB = await registerPasskey(baseUrl, setup.token, deviceB);
  const { secret, backupCodes } = await enrollSecondFactor(human.id);
  return { human, setup, deviceA, deviceB, passkeyA, passkeyB, secret, backupCodes };
}

test("the columns are written: a passkey second step and passkey sign-in set sign_in_passkey_id; a passkey step-up sets step_up_passkey_id, a later one without a passkey clears it", async ({ app, seed }) => {
  const { human, deviceA, passkeyA, backupCodes } = await person(app.baseUrl, seed);

  // Second step of a password sign-in answered with passkey A.
  const login = await post(app.baseUrl, "/api/auth/login", { email: human.email, password: "password123" });
  const challenge = login.body.challenge as string;
  const options = (await post(app.baseUrl, `${BASE}/passkeys/assertion/options`, { challenge })).body.options as Options;
  const verified = await post(app.baseUrl, `${BASE}/verify`, { challenge, webauthn: deviceA.assert(options) });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  // Passkey sign-in (both factors at once) with passkey A.
  const signInOptions = (await post(app.baseUrl, "/api/auth/passkey/options", {})).body.options as Options;
  const passkeySignIn = await post(app.baseUrl, "/api/auth/passkey/verify", { challenge: signInOptions.challenge, response: deviceA.assert(signInOptions) });
  assert.equal(passkeySignIn.status, 200, JSON.stringify(passkeySignIn.body));
  const families = await getDb().select().from(sessionFamilies).where(and(eq(sessionFamilies.userId, human.id), eq(sessionFamilies.secondFactorMethod, "passkey")));
  assert.equal(families.length, 2);
  for (const row of families) {
    assert.equal(row.signInPasskeyId, passkeyA);
    assert.equal(row.stepUpPasskeyId, null);
  }

  // A TOTP sign-in, stepped up with passkey A, then with a backup code.
  const session = await signInThroughSecondStepForTest(human.id, "totp");
  assert.equal((await family(session.familyId)).signInPasskeyId, null);
  await stepUpWithPasskey(app.baseUrl, session.token, deviceA);
  const stepped = await family(session.familyId);
  assert.equal(stepped.stepUpPasskeyId, passkeyA);
  assert.equal(stepped.secondFactorMethod, "passkey");
  const byCode = await post(app.baseUrl, `${BASE}/step-up`, { backupCode: backupCodes[0] }, session.token);
  assert.equal(byCode.status, 200, JSON.stringify(byCode.body));
  const replaced = await family(session.familyId);
  assert.equal(replaced.stepUpPasskeyId, null, "only the latest step-up counts");
  assert.equal(replaced.secondFactorMethod, "backup_code");

  // An app login approved by a sign-in verified with passkey A carries A.
  const approver = await signInThroughSecondStepForTest(human.id, "passkey", passkeyA);
  const appLogin = await createSession(await proofForAppLogin(human.id, approver.familyId));
  assert.equal((await family(appLogin.familyId)).signInPasskeyId, passkeyA);
});

test("removing passkey A signs out only the other sign-ins that used A (and app logins they approved); the removing one, B, TOTP, old ones verified before A, new ones without a recorded passkey, device and other people's sign-ins stay; the email says how many", async ({ app, seed }) => {
  const { human, deviceA, deviceB, passkeyA, passkeyB, secret, backupCodes } = await person(app.baseUrl, seed);
  const [registeredA] = await getDb().select({ createdAt: webauthnCredentials.createdAt }).from(webauthnCredentials).where(eq(webauthnCredentials.id, passkeyA));

  const current = await signInThroughSecondStepForTest(human.id, "passkey", passkeyA);
  const signedInWithA = await signInThroughSecondStepForTest(human.id, "passkey", passkeyA);
  const signedInWithB = await signInThroughSecondStepForTest(human.id, "passkey", passkeyB);
  const signedInWithTotp = await signInThroughSecondStepForTest(human.id, "totp");
  const steppedUpWithA = await signInThroughSecondStepForTest(human.id, "totp");
  await stepUpWithPasskey(app.baseUrl, steppedUpWithA.token, deviceA);
  const steppedUpThenCode = await signInThroughSecondStepForTest(human.id, "totp");
  await stepUpWithPasskey(app.baseUrl, steppedUpThenCode.token, deviceA);
  assert.equal((await post(app.baseUrl, `${BASE}/step-up`, { backupCode: backupCodes[0] }, steppedUpThenCode.token)).status, 200);
  // An app login approved by the sign-in with A inherits A.
  const appLogin = await createSession(await proofForAppLogin(human.id, signedInWithA.familyId));
  // Old sign-ins (before the columns): a passkey, which one unknown.
  const legacy = await signInThroughSecondStepForTest(human.id, "passkey");
  await setCreated(legacy.familyId, "old");
  // Old, then stepped up with B after the columns: still old, still ended.
  const legacyThenB = await signInThroughSecondStepForTest(human.id, "passkey");
  await setCreated(legacyThenB.familyId, "old");
  await stepUpWithPasskey(app.baseUrl, legacyThenB.token, deviceB);
  assert.equal((await family(legacyThenB.familyId)).stepUpPasskeyId, passkeyB);
  // Old, but verified before A existed: it cannot have used A.
  const legacyBeforeA = await signInThroughSecondStepForTest(human.id, "passkey");
  await setCreated(legacyBeforeA.familyId, "old");
  await getDb().update(sessionFamilies).set({ secondFactorVerifiedAt: new Date(registeredA!.createdAt.getTime() - 60_000) })
    .where(eq(sessionFamilies.id, legacyBeforeA.familyId));
  // New (after the cutoff): password and TOTP, then a step-up with B. Old, it would have been ended.
  const newTotpThenB = await signInThroughSecondStepForTest(human.id, "totp");
  await setCreated(newTotpThenB.familyId, "new");
  await stepUpWithPasskey(app.baseUrl, newTotpThenB.token, deviceB);
  const device = await createSession(await proofForDeviceLogin(human.id, current.familyId), undefined, { scope: "device" });
  // Someone else's sign-in that the legacy rule would match if it were theirs.
  const stranger = await seed.human();
  await enrollSecondFactor(stranger.id);
  const strangerLegacy = await signInThroughSecondStepForTest(stranger.id, "passkey");
  await setCreated(strangerLegacy.familyId, "old");

  const { result: removed, deliveries } = await withEmails(() =>
    request(app.baseUrl, "DELETE", `${BASE}/passkeys/${passkeyA}`, { code: totpCode(secret) }, current.token));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));

  const revoked = async (familyId: string) => (await family(familyId)).revokedReason;
  assert.equal(await revoked(signedInWithA.familyId), "second_factor_changed");
  assert.equal(await revoked(steppedUpWithA.familyId), "second_factor_changed");
  assert.equal(await revoked(appLogin.familyId), "second_factor_changed", "an app login approved with A ends with A");
  assert.equal(await revoked(legacy.familyId), "second_factor_changed");
  assert.equal(await revoked(legacyThenB.familyId), "second_factor_changed", "an old sign-in stays old");
  for (const kept of [current, signedInWithB, signedInWithTotp, steppedUpThenCode, legacyBeforeA, newTotpThenB, device]) {
    assert.equal(await revoked(kept.familyId), null, kept.familyId);
  }
  assert.equal(await revoked(strangerLegacy.familyId), null, "another person's sign-ins are never touched");
  const refreshed = await post(app.baseUrl, "/api/auth/refresh", { refreshToken: signedInWithA.refreshToken });
  assert.equal(refreshed.status, 401);
  assert.equal(refreshed.body.code, "session_revoked");

  assert.deepEqual(await removedAudit(human.id), {
    sessionFamilyId: current.familyId, passkeyId: passkeyA, method: "totp", scope: "passkey", signedOutSessionCount: 5,
  });
  assert.match(removedEmailText(deliveries, human.email), /5 other sign-ins that used it were signed out\. Your computers and the raft CLI stay connected\./);
});

test("signOutAll: every other own sign-in is signed out, as before; device and other people's sign-ins stay; the email says how many", async ({ app, seed }) => {
  const { human, passkeyA, passkeyB, secret } = await person(app.baseUrl, seed);
  const current = await signInThroughSecondStepForTest(human.id, "totp");
  const withB = await signInThroughSecondStepForTest(human.id, "passkey", passkeyB);
  const withTotp = await signInThroughSecondStepForTest(human.id, "totp");
  const device = await createSession(await proofForDeviceLogin(human.id, current.familyId), undefined, { scope: "device" });
  const stranger = await seed.human();
  const strangers = await signInForTest(stranger.id);

  const invalid = await request(app.baseUrl, "DELETE", `${BASE}/passkeys/${passkeyA}`, { code: totpCode(secret), signOutAll: "yes" }, current.token);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_request");

  const { result: removed, deliveries } = await withEmails(() =>
    request(app.baseUrl, "DELETE", `${BASE}/passkeys/${passkeyA}`, { code: totpCode(secret), signOutAll: true }, current.token));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  for (const out of [withB, withTotp]) assert.equal((await family(out.familyId)).revokedReason, "second_factor_changed");
  // The setup sign-in from before two-step verification went on is another own sign-in too.
  const others = await getDb().select().from(sessionFamilies).where(and(eq(sessionFamilies.userId, human.id), eq(sessionFamilies.scope, "full")));
  assert.deepEqual(others.filter((row) => row.revokedAt === null).map((row) => row.id), [current.familyId]);
  assert.equal((await family(device.familyId)).revokedAt, null);
  assert.equal((await family(strangers.familyId)).revokedAt, null);
  assert.deepEqual(await removedAudit(human.id), {
    sessionFamilyId: current.familyId, passkeyId: passkeyA, method: "totp", scope: "all", signedOutSessionCount: others.length - 1,
  });
  assert.match(removedEmailText(deliveries, human.email), new RegExp(`As you asked, ${others.length - 1} other sign-ins were signed out\\.`));
});

test("a passkey no other sign-in used: nobody is signed out and the email says so", async ({ app, seed }) => {
  const { human, passkeyB, secret } = await person(app.baseUrl, seed);
  const current = await signInThroughSecondStepForTest(human.id, "totp");
  const other = await signInThroughSecondStepForTest(human.id, "totp");

  const { result: removed, deliveries } = await withEmails(() =>
    request(app.baseUrl, "DELETE", `${BASE}/passkeys/${passkeyB}`, { code: totpCode(secret) }, current.token));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await family(other.familyId)).revokedAt, null);
  assert.equal(((await removedAudit(human.id)) as Json).signedOutSessionCount, 0);
  assert.match(removedEmailText(deliveries, human.email), /None of your other sign-ins used it, so none were signed out\./);
});

test("a database that upgraded after 2026-12-31: sign-ins from before its upgrade (and its rolling deploy) that used a passkey are signed out; later ones are judged by the passkey they recorded", async ({ app, seed }) => {
  const { human, deviceB, passkeyA, passkeyB, secret } = await person(app.baseUrl, seed);
  const upgradedAt = new Date("2027-03-01T00:00:00Z");
  await setMigrationRanAt(upgradedAt);
  const current = await signInThroughSecondStepForTest(human.id, "totp");
  // Created after the old fixed date but before this database recorded passkey use.
  const beforeUpgrade = await signInThroughSecondStepForTest(human.id, "passkey");
  await setCreatedAt(beforeUpgrade.familyId, new Date("2027-02-01T00:00:00Z"));
  // Created by a replica of the release before, during the rolling deploy.
  const duringRollout = await signInThroughSecondStepForTest(human.id, "passkey");
  await setCreatedAt(duringRollout.familyId, new Date(upgradedAt.getTime() + DAY / 2));
  // After the upgrade: signed in with B, and password and TOTP then a step-up with B.
  const afterWithB = await signInThroughSecondStepForTest(human.id, "passkey", passkeyB);
  await setCreatedAt(afterWithB.familyId, new Date(upgradedAt.getTime() + 2 * DAY));
  const afterTotpThenB = await signInThroughSecondStepForTest(human.id, "totp");
  await setCreatedAt(afterTotpThenB.familyId, new Date(upgradedAt.getTime() + 2 * DAY));
  await stepUpWithPasskey(app.baseUrl, afterTotpThenB.token, deviceB);

  const removed = await request(app.baseUrl, "DELETE", `${BASE}/passkeys/${passkeyA}`, { code: totpCode(secret) }, current.token);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));

  assert.equal((await family(beforeUpgrade.familyId)).revokedReason, "second_factor_changed", "before the upgrade: which passkey is unknown");
  assert.equal((await family(duringRollout.familyId)).revokedReason, "second_factor_changed", "within the rolling deploy margin");
  for (const kept of [current, afterWithB, afterTotpThenB]) assert.equal((await family(kept.familyId)).revokedAt, null, kept.familyId);
});

test("a database that upgraded before 2026-12-31 keeps 2026-12-31 as its cut-off", async ({ app, seed }) => {
  const { human, passkeyA, secret } = await person(app.baseUrl, seed);
  await setMigrationRanAt(new Date("2026-12-05T00:00:00Z"));
  const current = await signInThroughSecondStepForTest(human.id, "totp");
  const before = await signInThroughSecondStepForTest(human.id, "passkey");
  await setCreatedAt(before.familyId, new Date("2026-12-30T23:00:00Z"));
  const after = await signInThroughSecondStepForTest(human.id, "passkey");
  await setCreatedAt(after.familyId, new Date("2026-12-31T01:00:00Z"));

  const removed = await request(app.baseUrl, "DELETE", `${BASE}/passkeys/${passkeyA}`, { code: totpCode(secret) }, current.token);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await family(before.familyId)).revokedReason, "second_factor_changed");
  assert.equal((await family(after.familyId)).revokedAt, null, "after the cut-off, no recorded sign-in passkey means none was used");
});

test("the migration records one time it ran, which the server may read but not change", async ({ db }) => {
  const rows = await db.select().from(passkeyUseIdsMigration);
  assert.equal(rows.length, 1);
  assert.ok(rows[0]!.ranAt.getTime() <= Date.now());
  const [privileges] = (await db.execute(sql`
    SELECT has_table_privilege('slock_server_rw', 'passkey_use_ids_migration', 'SELECT') AS can_select,
      has_table_privilege('slock_server_rw', 'passkey_use_ids_migration', 'INSERT') AS can_insert,
      has_any_column_privilege('slock_server_rw', 'passkey_use_ids_migration', 'UPDATE') AS can_update,
      has_table_privilege('slock_server_rw', 'passkey_use_ids_migration', 'DELETE') AS can_delete
  `)).rows;
  assert.deepEqual(privileges, { can_select: true, can_insert: false, can_update: false, can_delete: false });
});
