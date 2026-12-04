// social_signup_refused (Nova, 2026-11-22): POST /api/auth/mobile/oauth/complete
// refused to create a NEW account for a social profile because the request did
// not accept the current terms (Raft Desktop's dead end). One row per refused
// request, with the client, the provider and the reason, and nothing else.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { CURRENT_LEGAL_ACCEPTANCE } from "@botiverse/raft-shared";

import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { oauthTransactions, users } from "../db/schema";
import { PRODUCT_EVENT_SINK_APP_KEY } from "../services/productEventIngest";
import type { ProductEventRow, ProductEventSink } from "../services/productEventScopeDbWriter";
import { createSocialAuthCompletion } from "../services/socialAuthService";
import { socialCompletionCookie } from "../test/integration/socialCompletionCookie";

const test = createApiTest();

const ENV = {
  APP_URL: "https://app.raft.test",
  MOBILE_OAUTH_RETURN_URI: "raft://oauth/callback",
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
type Provider = "google" | "github" | "apple";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const pkce = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

const ACCEPTED = {
  acceptTerms: true,
  termsVersion: CURRENT_LEGAL_ACCEPTANCE.termsVersion,
  privacyVersion: CURRENT_LEGAL_ACCEPTANCE.privacyVersion,
};
const DESKTOP = { "X-Raft-Client-Platform": "desktop_app" };

/**
 * A mobile OAuth handoff code + its verifier, as the provider callback leaves
 * it: for a profile with no account (`userId` omitted) or for an existing one.
 */
async function mobileHandoff(options: { provider: Provider; email: string; userId?: string }): Promise<{ code: string; codeVerifier: string }> {
  const code = randomBytes(24).toString("hex");
  const codeVerifier = randomBytes(32).toString("base64url");
  await getDb().insert(oauthTransactions).values({
    codeHash: sha256(code), provider: options.provider, mode: "login", intendedAction: "login", status: "provider_completed",
    codeChallenge: pkce(codeVerifier), userId: options.userId, providerUserId: `profile-${randomUUID()}`, providerEmail: options.email,
    returnTo: "raft://oauth/callback", expiresAt: new Date(Date.now() + 5 * 60_000),
  });
  return { code, codeVerifier };
}

async function complete(baseUrl: string, body: Json, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/api/auth/mobile/oauth/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) as Json };
}

async function userByEmail(email: string) {
  const [user] = await getDb().select().from(users).where(eq(users.email, email));
  return user;
}

/** Every product event the app records from here on (routes record without awaiting, so a read waits for them to land). */
function captureAllProductEvents(app: { app: { set(key: string, value: unknown): unknown } }) {
  const all: ProductEventRow[] = [];
  const sink: ProductEventSink = { enqueue: (batch) => { all.push(...batch); }, flush: async () => {} };
  app.app.set(PRODUCT_EVENT_SINK_APP_KEY, sink);
  return {
    /** Wait (up to two seconds) for `count` rows of the event, then a little longer for an unwanted one, and assert exactly that many. */
    async expect(event: string, count: number, label: string): Promise<ProductEventRow[]> {
      const rows = () => all.filter((row) => row.event === event);
      const until = Date.now() + 2000;
      while (rows().length < count && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(rows().length, count, `${label}: ${JSON.stringify(all.map((row) => [row.event, row.properties]))}`);
      return rows();
    },
  };
}

test("social_signup_refused: a new social profile without terms acceptance is refused and recorded once per request, with the client, the provider and the reason only", async ({ app }) => {
  const events = captureAllProductEvents(app);
  const email = "new-desktop-person@slock.test";
  const handoff = await mobileHandoff({ provider: "google", email });

  // What Raft Desktop sends: the handoff and nothing about the terms.
  const refused = await complete(app.baseUrl, handoff, DESKTOP);
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error, "LEGAL_ACCEPTANCE_REQUIRED");
  assert.deepEqual(refused.body.legal, CURRENT_LEGAL_ACCEPTANCE);
  assert.equal(await userByEmail(email), undefined);

  const [row] = await events.expect("social_signup_refused", 1, "one refused request, one row");
  assert.deepEqual(row.properties, { platform: "desktop_app", method: "google", reason: "legal_acceptance_required" });
  assert.equal(row.analytics_id, null, "no account exists, so no person");
  assert.equal(row.server_id, null);
  assert.equal(row.source, "server");
  assert.equal(row.client_session_id, null);
  const serialized = JSON.stringify(row);
  for (const secret of [email, "slock.test", "profile-", handoff.code, handoff.codeVerifier, "127.0.0.1", "::1"]) {
    assert.equal(serialized.includes(secret), false, `the row carries no ${secret}`);
  }

  // Attempts, not people: the same person trying again is another row (the handoff is not spent by a refusal).
  assert.equal((await complete(app.baseUrl, handoff, DESKTOP)).status, 422);
  await events.expect("social_signup_refused", 2, "no dedupe");

  // A stale terms version is the other refusal (409 TERMS_CHANGED). No client header: `unknown`, as on account_created.
  const stale = await complete(app.baseUrl, { ...handoff, ...ACCEPTED, termsVersion: "2020-01-01" });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "TERMS_CHANGED");
  const rows = await events.expect("social_signup_refused", 3, "the stale-terms refusal is recorded too");
  assert.deepEqual(rows[2].properties, { platform: "unknown", method: "google", reason: "terms_changed" });
  assert.equal(await userByEmail(email), undefined);

  // With acceptance the account is made: account_created, and no further refusal.
  const accepted = await complete(app.baseUrl, { ...handoff, ...ACCEPTED }, DESKTOP);
  assert.equal(accepted.status, 200);
  assert.ok(accepted.body.accessToken);
  assert.ok(await userByEmail(email));
  const [created] = await events.expect("account_created", 1, "the sign-up that went through");
  assert.deepEqual(created.properties, { platform: "desktop_app", method: "google", invited: false });
  await events.expect("social_signup_refused", 3, "a successful sign-up is not a refusal");
});

test("social_signup_refused: a sign-up that accepts the terms at once records account_created and no refusal", async ({ app }) => {
  const events = captureAllProductEvents(app);
  const handoff = await mobileHandoff({ provider: "github", email: "accepts-at-once@slock.test" });
  const accepted = await complete(app.baseUrl, { ...handoff, ...ACCEPTED }, DESKTOP);
  assert.equal(accepted.status, 200);
  const [created] = await events.expect("account_created", 1, "the new account");
  assert.deepEqual(created.properties, { platform: "desktop_app", method: "github", invited: false });
  await events.expect("social_signup_refused", 0, "nothing was refused");
});

// Nova, 2026-11-22 (#proj-analytics:#52): Raft Desktop sends the download link's values with the acceptance.
test("account_created: a Raft Desktop third-party sign-up carries its campaign, by the same rules as the web's", async ({ app }) => {
  const events = captureAllProductEvents(app);
  const handoff = await mobileHandoff({ provider: "google", email: "campaign-desktop@slock.test" });
  const campaign = { utm_source: "newsletter", utm_medium: "someone@slock.test", utm_campaign: "autumn", referrer_domain: "news.example.com" };
  const accepted = await complete(app.baseUrl, { ...handoff, ...ACCEPTED, ...campaign }, DESKTOP);
  assert.equal(accepted.status, 200);
  const [created] = await events.expect("account_created", 1, "the new account");
  assert.deepEqual(created.properties, { platform: "desktop_app", method: "google", invited: false, utm_source: "newsletter", utm_campaign: "autumn", referrer_domain: "example.com" });
});

test("social_signup_refused: nothing for an existing account's sign-in, for a refusal that is not about the terms, nor for the web flow's terms step", async ({ app, seed }) => {
  const events = captureAllProductEvents(app);

  // An existing account signs in without any terms fields (every Desktop sign-in): no refusal, nothing recorded.
  const human = await seed.human();
  const signIn = await complete(app.baseUrl, await mobileHandoff({ provider: "github", email: "someone@github.test", userId: human.id }), DESKTOP);
  assert.equal(signIn.status, 200);
  assert.ok(signIn.body.accessToken);

  // A new profile refused for another reason (a wrong PKCE verifier) is not this event.
  const handoff = await mobileHandoff({ provider: "apple", email: "wrong-verifier@slock.test" });
  const mismatch = await complete(app.baseUrl, { code: handoff.code, codeVerifier: "someone-else-verifier-0123456789" }, DESKTOP);
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.code, "pkce_mismatch");

  // The web flow answers the same 422 as the normal step before its terms screen: not a dead end, not recorded.
  const webCode = await createSocialAuthCompletion({
    provider: "google",
    mode: "login",
    intendedAction: "login",
    providerUserId: "google-web-terms-step",
    providerEmail: "web-terms-step@slock.test",
    providerDisplayName: "Web Terms Step",
    providerEmailVerified: true,
    returnTo: "/",
  });
  const web = await fetch(`${app.baseUrl}/api/auth/google/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raft-Client-Platform": "browser", Cookie: socialCompletionCookie("google", webCode) },
    body: JSON.stringify({ code: webCode }),
  });
  assert.equal(web.status, 422);

  await events.expect("social_signup_refused", 0, "only a new account refused for the terms on the mobile/desktop route");
  await events.expect("account_created", 0, "and no account was made");
});

test("social_signup_refused: a failing sink does not change the refusal", async ({ app }) => {
  let enqueued = 0;
  app.app.set(PRODUCT_EVENT_SINK_APP_KEY, { enqueue: () => { enqueued += 1; throw new Error("sink down"); }, flush: async () => {} });
  const handoff = await mobileHandoff({ provider: "github", email: "sink-down@slock.test" });
  const refused = await complete(app.baseUrl, handoff, DESKTOP);
  assert.equal(refused.status, 422);
  assert.deepEqual(refused.body, { error: "LEGAL_ACCEPTANCE_REQUIRED", legal: CURRENT_LEGAL_ACCEPTANCE });
  const until = Date.now() + 2000;
  while (enqueued === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(enqueued, 1, "the sink was reached and threw");
  // The server is still answering, and the handoff is still usable after the failed write.
  assert.equal((await complete(app.baseUrl, { ...handoff, ...ACCEPTED }, DESKTOP)).status, 200);
});
