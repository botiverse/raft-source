// #triage:#824: every read-mutation route of the web client carries the
// per-person in-flight cap ahead of its handler. With the person's slots
// already taken, each route answers 429 read_mutation_busy and writes nothing
// (no read_mutations row); once a slot is free the same request goes through.
import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { channels, readMutations, users } from "../db/schema";
import { createServer } from "../services/serverService";
import {
  READ_MUTATION_IN_FLIGHT_CAP_ENV,
  RECOMMENDED_READ_MUTATION_IN_FLIGHT_CAP,
  readMutationsInFlight,
  resetReadMutationInFlightForTests,
  tryTakeReadMutationSlot,
} from "./readMutationInFlightCap";

const test = createApiTest();

async function login(baseUrl: string, email: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "password123" }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { accessToken: string }).accessToken;
}

test("each read-mutation route refuses 429 read_mutation_busy at the cap, writes nothing, and passes once a slot is free", async ({ app }) => {
  resetReadMutationInFlightForTests();
  // Off by default (#triage:#824); run with the cap production turns on.
  vi.stubEnv(READ_MUTATION_IN_FLIGHT_CAP_ENV, String(RECOMMENDED_READ_MUTATION_IN_FLIGHT_CAP));
  const [owner] = await getDb().insert(users).values({
    email: `read-cap-${randomUUID()}@test.invalid`,
    name: `ReadCap${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServer("Read Cap", `read-cap-${randomUUID()}`, owner.id);
  const [scope] = await getDb().select().from(channels).where(eq(channels.serverId, server.id)).limit(1);
  assert.ok(scope);
  const token = await login(app.baseUrl, owner.email);
  const headers = { Authorization: `Bearer ${token}`, "X-Server-Id": server.id, "Content-Type": "application/json" };
  const post = (path: string, body?: unknown) => fetch(`${app.baseUrl}/api/channels${path}`, {
    method: "POST",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  const releases = Array.from({ length: RECOMMENDED_READ_MUTATION_IN_FLIGHT_CAP }, () => tryTakeReadMutationSlot(owner.id));
  try {
    const routes: Array<[string, unknown?]> = [
      [`/${scope.id}/read`, { seq: 1 }],
      [`/${scope.id}/read-all`],
      [`/${scope.id}/conversation-read-all`],
      [`/${scope.id}/unread`],
      ["/inbox/read-all"],
      ["/inbox/done", { channelId: scope.id, throughActivitySeq: "1", frontierSpace: "storage" }],
      ["/threads/done", { threadChannelId: randomUUID(), throughActivitySeq: "1", frontierSpace: "storage" }],
    ];
    for (const [path, body] of routes) {
      const response = await post(path, body);
      assert.equal(response.status, 429, `${path}: ${await response.clone().text()}`);
      assert.equal(response.headers.get("retry-after"), "1", path);
      const refusal = await response.json() as { code?: string; errorCode?: string; retryAfterSeconds?: number };
      assert.equal(refusal.code, "read_mutation_busy", path);
      assert.equal(refusal.errorCode, "read_mutation_busy", path);
      assert.equal(refusal.retryAfterSeconds, 1, path);
    }
    const admitted = await getDb().select().from(readMutations).where(eq(readMutations.principalId, owner.id));
    assert.equal(admitted.length, 0, "a refused request admits no read mutation");
    assert.equal(readMutationsInFlight(owner.id), RECOMMENDED_READ_MUTATION_IN_FLIGHT_CAP, "refusals take no slot");
  } finally {
    releases[0]?.();
  }

  const passed = await post("/inbox/read-all");
  assert.equal(passed.status, 200, await passed.clone().text());
  for (const release of releases) release?.();
  // The request's own slot goes back when its response finishes.
  await vi.waitFor(() => assert.equal(readMutationsInFlight(owner.id), 0));
  resetReadMutationInFlightForTests();
  vi.unstubAllEnvs();
});
