import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { dbTest as test } from "../test/integration/dbTest";
import { agentOperatorEvents, agents, servers, users } from "../db/schema";
import {
  listAgentOperatorEvents,
  recordAgentOperatorEvent,
  recordAgentResetReleasedDeliveryHold,
} from "./agentOperatorEvents";

test("recordAgentResetReleasedDeliveryHold stamps factual runtime/model audit details onto the restart row without leaking them into overview views", async ({ db }) => {
  const suffix = randomUUID().slice(0, 8);
  const resetId = randomUUID();

  const [user] = await db.insert(users).values({
    email: `audit-${suffix}@example.com`,
    name: `audit_${suffix}`,
    passwordHash: "hash",
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning({ id: users.id });
  const [server] = await db.insert(servers).values({
    slug: `srv-${suffix}`,
    name: "Audit Server",
    ownerId: user!.id,
  }).returning({ id: servers.id });
  const userId = user!.id;
  const serverId = server!.id;
  const [agent] = await db.insert(agents).values({
    serverId,
    name: `agy-bot-${suffix}`,
    runtime: "antigravity",
    model: "gemini-3.8-pro",
  }).returning({ id: agents.id });
  const agentId = agent!.id;

  const recorded = await recordAgentOperatorEvent({
    id: resetId,
    serverId,
    agentId,
    kind: "restart",
    actorUserId: userId,
    details: { resetStartedAt: "2026-11-28 09:50:00.000000+00" },
  });
  assert.equal(recorded, true);

  // Ordinary restart has no releasedDeliveryHold / runtime / model audit fields.
  const [before] = await db.select().from(agentOperatorEvents).where(eq(agentOperatorEvents.id, resetId));
  assert.deepEqual(before?.details, { resetStartedAt: "2026-11-28 09:50:00.000000+00" });

  // Stamping an actually-released hold merges factual runtime & model onto the same row.
  const updated = await recordAgentResetReleasedDeliveryHold(resetId, {
    releasedDeliveryHold: "quota_exhausted",
    runtime: "antigravity",
    model: "gemini-3.8-pro",
  });
  assert.equal(updated, true);

  const [after] = await db.select().from(agentOperatorEvents).where(eq(agentOperatorEvents.id, resetId));
  assert.deepEqual(after?.details, {
    resetStartedAt: "2026-11-28 09:50:00.000000+00",
    releasedDeliveryHold: "quota_exhausted",
    runtime: "antigravity",
    model: "gemini-3.8-pro",
  });
  assert.equal(after?.actorUserId, userId);

  // Overview projection never exposes internal audit details on restart rows.
  const page = await listAgentOperatorEvents({ id: agentId, serverId });
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0]!.details, undefined);

  // Absent model is omitted cleanly without failing.
  const noModelResetId = randomUUID();
  await recordAgentOperatorEvent({
    id: noModelResetId,
    serverId,
    agentId,
    kind: "restart",
    actorUserId: userId,
  });
  assert.equal(
    await recordAgentResetReleasedDeliveryHold(noModelResetId, {
      releasedDeliveryHold: "provider_limit",
      runtime: "claude",
      model: null,
    }),
    true,
  );
  const [noModelRow] = await db.select().from(agentOperatorEvents).where(eq(agentOperatorEvents.id, noModelResetId));
  assert.deepEqual(noModelRow?.details, {
    releasedDeliveryHold: "provider_limit",
    runtime: "claude",
  });

  // Unknown resetId returns false cleanly.
  assert.equal(
    await recordAgentResetReleasedDeliveryHold(randomUUID(), {
      releasedDeliveryHold: "quota_exhausted",
      runtime: "antigravity",
      model: "gemini-3.8-pro",
    }),
    false,
  );
});
