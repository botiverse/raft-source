/**
 * The personal assistant was removed (#proj-assistant:#41). An
 * `assistant:owner_action` card left open in an owner's DM runs nothing when
 * confirmed (410 assistant_removed, never marked done); the removal script
 * withdraws the open ones (#18163).
 *
 * Old cards are stood up from an ordinary prepared card by giving its row the
 * removed type: preparing one is no longer possible.
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { actionCards } from "../db/schema";
import { cardRow, channelsNamed, post, prepareCreate, seed } from "../test/actionCardFormFixture";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function oldOwnerActionCard(f: Awaited<ReturnType<typeof seed>>, name: string) {
  const card = await prepareCreate(f, { name, initialHumans: [] });
  await getDb().update(actionCards).set({ actionType: "assistant:owner_action" }).where(eq(actionCards.messageId, card.messageId));
  return card;
}

test("confirming an old assistant owner-action card is refused 410 and runs nothing", async ({ app }) => {
  const f = await seed(app);
  const card = await oldOwnerActionCard(f, "never-made");
  const res = await post(app.baseUrl, f, "owner", `${card.messageId}/execute`, { expectedState: "prepared" });
  assert.equal(res.status, 410, res.text);
  assert.equal(res.body.errorCode, "assistant_removed");
  assert.equal((await cardRow(card.messageId)).state, "prepared", "never marked done");
  assert.equal((await channelsNamed(f.server.id, "never-made")).length, 0, "its operation did not run");
});
