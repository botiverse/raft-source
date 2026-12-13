/**
 * The personal assistant's removal (#proj-assistant:#41): the removal script
 * also withdraws the assistants' `assistant:owner_action` cards still open in
 * owners' DMs, so they show ended instead of a live button.
 *
 * The cards are stood up from an ordinary prepared card by giving its row the
 * owner-action type: the script reads only the row's type and state.
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { getDb } from "../db/index";
import { actionCards } from "../db/schema";
import { removePersonalAssistants } from "../services/personalAssistantRemoval";
import { cardRow, prepareCreate, seed } from "../test/actionCardFormFixture";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function ownerActionCard(f: Awaited<ReturnType<typeof seed>>, name: string) {
  const card = await prepareCreate(f, { name, initialHumans: [] });
  await getDb().update(actionCards).set({ actionType: "assistant:owner_action" }).where(eq(actionCards.messageId, card.messageId));
  return card;
}

test("open owner-action cards are counted, withdrawn with --apply, and a second run finds none", async ({ app }) => {
  const f = await seed(app);
  const other = await seed(app);
  const open = await ownerActionCard(f, "open-one");
  const ordinary = await prepareCreate(f, { name: "ordinary-one", initialHumans: [] });
  const elsewhere = await ownerActionCard(other, "elsewhere");

  const dry = await removePersonalAssistants({ apply: false, serverId: f.server.id });
  assert.deepEqual(dry.ownerActionCards, { open: 1, ended: 0 });
  assert.equal((await cardRow(open.messageId)).state, "prepared", "counting changes nothing");

  const applied = await removePersonalAssistants({ apply: true, serverId: f.server.id });
  assert.deepEqual(applied.ownerActionCards, { open: 1, ended: 1 });
  assert.equal((await cardRow(open.messageId)).state, "withdrawn");
  assert.equal((await cardRow(ordinary.messageId)).state, "prepared", "another type's card is untouched");
  assert.equal((await cardRow(elsewhere.messageId)).state, "prepared", "--server scopes the run");

  const again = await removePersonalAssistants({ apply: true, serverId: f.server.id });
  assert.deepEqual(again.ownerActionCards, { open: 0, ended: 0 }, "re-runnable");
});
