// The agent:migrate_batch card (#wg-agent-migration:#31, contract v2 §1–§3):
// prepare posts the card and records its batch in one transaction, answering
// with the batch, its hash, expiry and the checks at prepare; a refused list
// posts nothing; the card is never executed nor marked executed by a client;
// confirming marks it executed by the person and the card follows the batch
// (redraw); its agent withdraws it with `raft action withdraw`, an owner or
// admin from the confirm page, nobody else.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { asServerId, type ActionCardMetadata, type AgentMigrateBatchAction } from "@botiverse/raft-shared";
import { formatAgentActionCardView } from "@botiverse/raft-shared/src/agentCliSurface";
import { getDb } from "../db/index";
import { actionCards, agentMigrationBatches, messages } from "../db/schema";
import {
  ActionCardError,
  executeActionCard,
  markActionCardExecuted,
  prepareActionCard,
  withdrawQuestionCard,
} from "../services/actionCardsService";
import {
  getAgentMigrationBatch,
  markAgentMigrationBatchItemFailed,
  markAgentMigrationBatchItemRunning,
  markAgentMigrationBatchItemSucceeded,
} from "../services/agentMigrationBatch";
import { redrawAgentMigrationBatchCard } from "../services/agentMigrationBatchCard";
import { listAgentActionCards, viewAgentActionCard } from "../services/agentActionCardsRead";
import { threadReplyBatchReporter } from "../services/agentMigrationBatchReports";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { createApiTest } from "../test/integration/apiTest";
import * as channelService from "../services/channelService";
import { disableBatchFlag, seedBatchWorld, type BatchWorld } from "../test/agentMigrationBatchFixture";
import { mintAgentCredential } from "../services/agentCredentialService";

const test = createApiTest();
const GIB = 1024 ** 3;

async function call(app: { baseUrl: string }, w: BatchWorld, token: string, path: string, body?: unknown) {
  const response = await fetch(`${app.baseUrl}/api/agent-migration-batches${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "X-Server-Id": w.server.id, "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
}

async function cardOf(messageId: string) {
  const [row] = await getDb().select({ metadata: messages.actionMetadata, state: actionCards.state, executedBy: actionCards.executedByUserId })
    .from(messages).innerJoin(actionCards, eq(actionCards.messageId, messages.id)).where(eq(messages.id, messageId)).limit(1);
  return { ...row!, metadata: row!.metadata as ActionCardMetadata };
}

async function cardError(promise: Promise<unknown>): Promise<ActionCardError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ActionCardError) return err;
    throw err;
  }
  assert.fail("expected an action card refusal");
}

/** Two agents on A (measured), to X and Y; Y offline unless `online`. */
async function world(app: Parameters<typeof seedBatchWorld>[0]) {
  const w = await seedBatchWorld(app);
  const a1 = await w.agent("b1", w.A.id);
  const a2 = await w.agent("b2", w.A.id);
  w.state.scans.set(w.A.id, new Map([[a1.id, GIB], [a2.id, GIB]]));
  // The real reporter, so confirm and the executor's events redraw the card (replies are skipped without io).
  app.app.set("agentMigrationBatchReporter", threadReplyBatchReporter({ io: null, orchestrator: w.orchestrator }));
  const prepare = (items: Array<{ agent: string; from: string; to: string }>, draftHint?: string) => prepareActionCard({
    serverId: w.server.id,
    requesterAgentId: w.ops.id,
    targetChannelId: w.channel.id,
    action: { type: "agent:migrate_batch", items, ...(draftHint ? { draftHint } : {}) },
    agentAuthored: true,
    orchestrator: w.orchestrator as AgentOrchestrator,
  });
  const moves = [
    { agent: `@${a1.name}`, from: w.A.name, to: w.X.name },
    { agent: a2.name, from: w.A.name, to: w.Y.name },
  ];
  return { w, a1, a2, prepare, moves };
}

test("prepare posts the card with its batch in one transaction and answers with the batch, its hash, expiry and checks", async ({ app }) => {
  const { w, a1, a2, prepare, moves } = await world(app);
  w.state.offline.add(w.Y.id);
  const card = await prepare(moves, "Draining hetzner-old.");

  const echo = card.migrationBatch!;
  assert.ok(echo, "prepare answers with the batch");
  const batch = (await getAgentMigrationBatch(w.server.id, echo.batchId))!;
  assert.equal(batch.cardMessageId, card.messageId, "the batch is the card's");
  assert.equal(batch.reportChannelId, w.channel.id);
  assert.equal(batch.state, "pending");
  assert.equal(echo.manifestSha256, batch.manifestSha256);
  assert.equal(echo.expiresAt, batch.expiresAt.toISOString());
  assert.equal(echo.prechecks.items.length, 2);
  assert.equal(echo.prechecks.ok, false, "Y is offline");

  // The card stores ids only, in order, each with its check at prepare.
  const stored = (await cardOf(card.messageId)).metadata;
  const action = stored.action as AgentMigrateBatchAction;
  assert.equal(action.type, "agent:migrate_batch");
  assert.equal(action.batchId, batch.id);
  assert.deepEqual(action.items.map((item) => [item.agentId, item.sourceMachineId, item.targetMachineId]), [
    [a1.id, w.A.id, w.X.id],
    [a2.id, w.A.id, w.Y.id],
  ]);
  // The target is not asked at prepare (no person): its runtime's sign-in is not checked yet; the rest passed.
  assert.equal(echo.prechecks.items[0]!.checks.find((check) => check.check === "runtime")?.code, "TARGET_RUNTIME_UNVERIFIED");
  assert.equal(action.items[0]!.precheck, "unknown", JSON.stringify(echo.prechecks.items[0]));
  assert.equal(action.items[1]!.precheck, "fail");
  assert.equal(action.items[1]!.precheckCode, "TARGET_COMPUTER_OFFLINE");
  assert.equal(JSON.stringify(stored).includes(`@${a1.name}`), false, "no handle kept");
  // Its one button opens the confirm page.
  const elements = Object.values(stored.presentation!.card!.spec.elements);
  const buttons = elements.filter((element) => element.type === "Button");
  assert.deepEqual(buttons.map((button) => button.type === "Button" && button.props.action), [{ kind: "open", intent: "migrate_agent_batch" }]);
  assert.equal(elements.filter((element) => element.type === "Field").length, 2, "one row per move");
});

test("a refused list posts no card: BATCH_TOO_LARGE with the limit, BATCH_SOURCE_MISMATCH, an agent already in another card", async ({ app }) => {
  const { w, prepare, moves } = await world(app);
  const before = await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, w.channel.id));
  const eleven = Array.from({ length: 11 }, () => moves[0]!);
  const tooLarge = await cardError(prepare(eleven));
  assert.equal(tooLarge.code, "BATCH_TOO_LARGE");
  assert.equal(tooLarge.status, 422);
  assert.equal(tooLarge.details?.maxItems, 10);
  assert.equal((await cardError(prepare([{ ...moves[0]!, from: w.B.name }]))).code, "BATCH_SOURCE_MISMATCH");
  const after = await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, w.channel.id));
  assert.equal(after.length, before.length, "nothing posted");

  await prepare(moves);
  assert.equal((await cardError(prepare([moves[0]!]))).code, "BATCH_AGENT_IN_OTHER_BATCH");
  const batches = await getDb().select({ id: agentMigrationBatches.id }).from(agentMigrationBatches).where(eq(agentMigrationBatches.serverId, w.server.id));
  assert.equal(batches.length, 1);
});

test("the card is never executed nor marked executed by a client; confirm marks it executed by the person and it follows the batch", async ({ app }) => {
  const { w, prepare, moves } = await world(app);
  const card = await prepare(moves);
  const serverId = asServerId(w.server.id);
  assert.equal((await cardError(executeActionCard({ messageId: card.messageId, serverId, userId: w.owner.id, webSessionFamilyId: null }))).code, "DIALOG_REQUIRED");
  assert.equal((await cardError(markActionCardExecuted({
    messageId: card.messageId, serverId, userId: w.owner.id,
    result: { kind: "agent-migration-batch", batchId: card.migrationBatch!.batchId, state: "completed", items: [] },
  }))).code, "DIALOG_REQUIRED");
  assert.equal((await cardOf(card.messageId)).state, "prepared");

  const confirmed = await call(app, w, w.ownerToken, `/${card.migrationBatch!.batchId}/confirm`, { manifestSha256: card.migrationBatch!.manifestSha256 });
  assert.equal(confirmed.status, 202, JSON.stringify(confirmed.body));
  let shown = await cardOf(card.messageId);
  assert.equal(shown.state, "executed");
  assert.equal(shown.executedBy, w.owner.id);
  assert.equal(shown.metadata.executedByUserId, w.owner.id);
  assert.deepEqual(shown.metadata.result, {
    kind: "agent-migration-batch", batchId: card.migrationBatch!.batchId, state: "running", items: [{ state: "pending" }, { state: "pending" }],
  });

  // The batch moves on: the card is redrawn from its rows.
  const batchId = card.migrationBatch!.batchId;
  const now = new Date();
  await markAgentMigrationBatchItemRunning(batchId, 0, now);
  await markAgentMigrationBatchItemSucceeded(batchId, 0, now);
  await markAgentMigrationBatchItemRunning(batchId, 1, now);
  await markAgentMigrationBatchItemFailed({ batchId, idx: 1, code: "MIGRATION_TRANSPORT_LOST", message: "lost", now });
  const batch = (await getAgentMigrationBatch(w.server.id, batchId))!;
  assert.equal(await redrawAgentMigrationBatchCard({ batch, io: null }), true);
  shown = await cardOf(card.messageId);
  assert.deepEqual(shown.metadata.result, {
    kind: "agent-migration-batch", batchId, state: batch.state as "running", items: [{ state: "succeeded" }, { state: "failed", failureCode: "MIGRATION_TRANSPORT_LOST" }],
  });
  const summary = shown.metadata.presentation!.card!.result?.elements.summary;
  assert.ok(summary, "the result line says where the batch stands");
  // A confirmed card can't be withdrawn.
  assert.equal((await cardError(withdrawQuestionCard({ serverId: w.server.id, requesterAgentId: w.ops.id, messageRef: card.messageId }))).code, "BATCH_NOT_PENDING");
});

test("withdraw: its agent by short id (again: already withdrawn), an owner or admin from the confirm page; nobody else", async ({ app }) => {
  const { w, a1, prepare, moves } = await world(app);
  const card = await prepare([moves[0]!]);
  // B4 (Tenny 08259996): another agent that can see the card (in its channel) is told it isn't theirs, by full or short
  // id; one that can't see it (the channel is private) gets what a card that doesn't exist gets, by either.
  const outside = await w.agent("outside", w.B.id);
  const inside = await w.agent("inside", w.B.id);
  await channelService.addAgent(w.channel.id, inside.id);
  for (const messageRef of [card.messageId, card.messageId.slice(0, 8)]) {
    const seen = await cardError(withdrawQuestionCard({ serverId: w.server.id, requesterAgentId: inside.id, messageRef }));
    assert.deepEqual([seen.status, seen.code], [403, "NOT_REQUESTER"], messageRef);
    const unseen = await cardError(withdrawQuestionCard({ serverId: w.server.id, requesterAgentId: outside.id, messageRef }));
    assert.deepEqual([unseen.status, unseen.code], [404, "NOT_FOUND"], messageRef);
    assert.equal(unseen.message, (await cardError(withdrawQuestionCard({ serverId: w.server.id, requesterAgentId: outside.id, messageRef: "0000000000000000" }))).message);
  }
  assert.equal((await cardOf(card.messageId)).state, "prepared", "nobody else withdrew it");
  const first = await withdrawQuestionCard({ serverId: w.server.id, requesterAgentId: w.ops.id, messageRef: card.messageId.slice(0, 8) });
  assert.equal(first.alreadyWithdrawn, false);
  assert.equal(first.metadata.state, "withdrawn");
  assert.equal((await getAgentMigrationBatch(w.server.id, card.migrationBatch!.batchId))!.state, "cancelled");
  assert.equal((await cardOf(card.messageId)).state, "withdrawn");
  const again = await withdrawQuestionCard({ serverId: w.server.id, requesterAgentId: w.ops.id, messageRef: card.messageId });
  assert.equal(again.alreadyWithdrawn, true);
  // Withdrawn, its agent is free for another card.
  const next = await prepare([{ agent: a1.name, from: w.A.name, to: w.X.name }]);
  const batchId = next.migrationBatch!.batchId;
  const member = await call(app, w, w.memberToken, `/${batchId}/withdraw`);
  assert.equal(member.status, 403);
  assert.equal(member.body.code, "BATCH_WITHDRAW_FORBIDDEN");
  const admin = await call(app, w, w.adminToken, `/${batchId}/withdraw`);
  assert.equal(admin.status, 200, JSON.stringify(admin.body));
  assert.equal(admin.body.state, "cancelled");
  const [row] = await getDb().select({ stoppedBy: agentMigrationBatches.stoppedByUserId }).from(agentMigrationBatches)
    .where(and(eq(agentMigrationBatches.id, batchId), eq(agentMigrationBatches.serverId, w.server.id)));
  assert.equal(row!.stoppedBy, w.admin.id);
  assert.equal((await cardOf(next.messageId)).state, "withdrawn");
  const outsider = await call(app, w, w.outsiderToken, `/${batchId}/withdraw`);
  assert.equal(outsider.status, 404, "not in the card's conversation");
});

test("raft action list / view: withdrawable exactly while its batch is pending, with the withdraw command; not once confirmed or withdrawn", async ({ app }) => {
  const { w, prepare, moves } = await world(app);
  const read = { serverId: w.server.id, agentId: w.ops.id };
  const withdrawLine = (messageId: string) => `Next: raft action withdraw --message ${messageId.slice(0, 8)}`;

  // Before anyone confirms it: withdrawable, and view ends with its withdraw command.
  const card = await prepare([moves[0]!]);
  let view = await viewAgentActionCard({ ...read, messageRef: card.messageId });
  assert.deepEqual([view.state, view.open, view.withdrawable], ["open", true, true]);
  assert.ok(formatAgentActionCardView(view).trimEnd().endsWith(withdrawLine(card.messageId)), formatAgentActionCardView(view));
  assert.equal((await listAgentActionCards(read)).cards.find((listed) => listed.messageId === card.messageId)?.withdrawable, true);

  // Confirmed (the batch running) but its card not redrawn yet: still reads open, yet withdraw refuses it, so not withdrawable.
  const batchId = card.migrationBatch!.batchId;
  await getDb().update(agentMigrationBatches).set({ state: "running", confirmedAt: new Date(), confirmedByUserId: w.owner.id })
    .where(eq(agentMigrationBatches.id, batchId));
  view = await viewAgentActionCard({ ...read, messageRef: card.messageId });
  assert.deepEqual([view.open, view.withdrawable], [true, false]);
  assert.equal(formatAgentActionCardView(view).includes("raft action withdraw"), false, formatAgentActionCardView(view));
  assert.equal((await listAgentActionCards(read)).cards.find((listed) => listed.messageId === card.messageId)?.withdrawable, false);
  assert.equal((await cardError(withdrawQuestionCard({ serverId: w.server.id, requesterAgentId: w.ops.id, messageRef: card.messageId }))).code, "BATCH_NOT_PENDING");

  // Redrawn as confirmed: done, not withdrawable.
  assert.equal(await redrawAgentMigrationBatchCard({ batch: (await getAgentMigrationBatch(w.server.id, batchId))!, io: null }), true);
  view = await viewAgentActionCard({ ...read, messageRef: card.messageId });
  assert.deepEqual([view.state, view.open, view.withdrawable], ["done", false, false]);

  // Withdrawn: not withdrawable either.
  const other = await prepare([moves[1]!]);
  await withdrawQuestionCard({ serverId: w.server.id, requesterAgentId: w.ops.id, messageRef: other.messageId });
  view = await viewAgentActionCard({ ...read, messageRef: other.messageId });
  assert.deepEqual([view.state, view.open, view.withdrawable], ["withdrawn", false, false]);

  // Expired before anyone confirmed it (never confirmed, but not pending): withdraw refuses it, so not withdrawable.
  const third = await prepare([moves[1]!]);
  await getDb().update(agentMigrationBatches).set({ state: "expired", finishedAt: new Date() })
    .where(eq(agentMigrationBatches.id, third.migrationBatch!.batchId));
  view = await viewAgentActionCard({ ...read, messageRef: third.messageId });
  assert.equal(view.withdrawable, false);
  assert.equal((await cardError(withdrawQuestionCard({ serverId: w.server.id, requesterAgentId: w.ops.id, messageRef: third.messageId }))).code, "BATCH_NOT_PENDING");
});

test("the Agent API's prepare answers with migrationBatch; with the flag off the type is refused as one the server doesn't know", async ({ app }) => {
  const { w, moves } = await world(app);
  const { apiKey } = await mintAgentCredential({ agentId: w.ops.id, scopes: ["read", "send", "server", "tasks"], name: "ops-key", issuedVia: "computer", createdByUserId: null });
  const post = (action: unknown) => fetch(`${app.baseUrl}/internal/agent-api/prepare-action`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target: `#${w.channel.name}`, action }),
  });
  const posted = await post({ type: "agent:migrate_batch", items: [moves[0]] });
  const body = await posted.json() as Record<string, any>;
  assert.equal(posted.status, 201, JSON.stringify(body));
  assert.equal(typeof body.messageId, "string");
  assert.equal(body.migrationBatch.manifestSha256.length, 64);
  assert.equal(body.migrationBatch.prechecks.items.length, 1);
  assert.equal(body.metadata.presentation.card, undefined, "the agent gets the card without the human copy");

  const tooLarge = await post({ type: "agent:migrate_batch", items: Array.from({ length: 11 }, () => moves[0]) });
  const refused = await tooLarge.json() as Record<string, any>;
  assert.equal(tooLarge.status, 422);
  assert.equal(refused.errorCode, "BATCH_TOO_LARGE");
  assert.equal(refused.maxItems, 10, "the limit is in the refusal");

  await disableBatchFlag();
  const off = await post({ type: "agent:migrate_batch", items: [moves[1]] });
  const offBody = await off.json() as Record<string, any>;
  assert.equal(off.status, 400);
  assert.equal(offBody.errorCode, "INVALID_ACTION");
  assert.match(offBody.error, /unknown card type "agent:migrate_batch"/);
});
