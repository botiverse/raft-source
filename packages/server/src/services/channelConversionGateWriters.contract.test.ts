import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

// The gated online switch (finishOnlineMoveSwitch) rechecks the move under a
// writer gate instead of in its own transaction, so it is sound only if every
// writer of the six moved families' rows either re-asserts writability under
// the shared conversion lock (withChannelWriterFence,
// assertChannelWritableInTransaction and the drain/source fences: they see the
// gate), routes to the canonical channel during the move, or can never name a
// converting channel. The cleanup's backstop moves a straggler, but it is not
// the mechanism.
//
// Every production insert site of those families, by file and table, with
// why the gate holds there (#wg-rbac:#114 PR c's audit). A new site fails
// this test: say here how it meets the gate.
const EXPECTED: Record<string, Partial<Record<Table, number>>> = {
  // postServerBuiltActionCard: DMs only (approval and owner-action cards).
  // postActionCard: fenced on each of the card's sources (lockActionCardScope
  // then actionCardPostBinding's assertChannelConversionWritable) and stored through
  // getMessageStorageChannelIdForWrite, canonical during the move.
  "services/actionCardsService.ts": { messages: 2 },
  // enqueueAgentMigrationReceipt: refuses anything but a DM.
  "services/agentMigrationReceiptService.ts": { messages: 1 },
  // createOrReplayAgentSend: under withChannelWriterFence, storage resolved under the lock.
  "services/agentSendReplayService.ts": { messages: 1 },
  // writeAppAgentReminderMessage: the reminders conversation is a DM.
  "services/appAgentReminderMessageService.ts": { messages: 1 },
  // persistForwardBundle: withChannelWriterFence, storage resolved under the lock.
  "services/attachmentForwardService.ts": { messages: 1, attachments: 1 },
  // createAttachmentLifecycleFoundationWithExecutor: its transfer intent's adoption asserts writability.
  "services/attachmentLifecycleService.ts": { attachmentUploadReservations: 1 },
  // Each projection writer asserts writability in its transaction first
  // (the existing-object one since PR c: the Slack inbound reuse path).
  "services/attachmentProjectionWriterService.ts": { attachments: 3, attachmentUploadReservations: 1 },
  // createAttachmentTransferIntentWithExecutor: asserts writability first.
  "services/attachmentTransferIntentService.ts": { attachmentTransferIntents: 1 },
  // create: its transfer intent, in the same transaction, asserts writability first.
  "services/attachmentUploadSessionService.ts": { attachmentUploadSessions: 1 },
  // prepareTasks: the fenced conversion's own phase, under the exclusive conversion lock.
  "services/channelConversionPreparation.ts": { tasks: 2 },
  // insertCanonicalExternalMessageWithProfile: the inbound worker's transaction asserts writability; storage resolved under the lock.
  "services/externalProjectionService.ts": { messages: 1 },
  // createMessage and createOrReplayUserRandomSend: withChannelWriterFence.
  // persistPreparedSystemMessage: no production caller (a caller must fence).
  "services/messageService.ts": { messages: 3 },
  // The shared insert builder uses the executor supplied by each audited caller.
  "services/messageBodyWriter.ts": { messages: 2 },
  // Seat-request cards: DMs.
  "services/seatRequestService.ts": { messages: 2 },
  // withTaskWriter / withTaskChannelWriter (withChannelWriterFence), storage asserted under the lock.
  "services/taskService.ts": { messages: 1, tasks: 3 },
  // createWorkflowTask: assertChannelWritableInTransaction, storage resolved under the lock.
  "services/workflowService.ts": { messages: 1, tasks: 1 },
};

const TABLES = ["messages", "tasks", "attachments", "attachmentUploadSessions", "attachmentUploadReservations", "attachmentTransferIntents"] as const;
type Table = typeof TABLES[number];
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function productionFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return entry === "test" ? [] : productionFiles(full);
    return full.endsWith(".ts") && !full.endsWith(".test.ts") && !full.includes(".testkit.") ? [full] : [];
  });
}

test("every production insert into the online move's six families is accounted for against the writer gate", () => {
  const found: Record<string, Partial<Record<Table, number>>> = {};
  for (const file of productionFiles(SRC)) {
    const source = readFileSync(file, "utf8");
    for (const table of TABLES) {
      const count = (source.match(new RegExp(`\\.insert\\(\\s*${table}\\s*\\)|INSERT INTO \\$\\{${table}\\}`, "g")) ?? []).length;
      // Keep auditing each logical message writer after centralizing the SQL.
      const calls = table === "messages" ? (source.match(/\b(?:insertMessageBody|insertChatBody|insertForwardBody)\s*\(/g) ?? []).length : 0;
      const relative = path.relative(SRC, file);
      const fused = table === "messages" ? (source.match(/INSERT INTO messages\s*\(/gi) ?? []).length : 0;
      const sites = count + fused + (relative === "services/messageBodyWriter.ts" ? 0 : calls);
      if (sites > 0) (found[relative] ??= {})[table] = sites;
    }
  }
  assert.deepEqual(found, EXPECTED, "an insert site was added, moved or removed: say in EXPECTED how it meets the gated switch's writer gate");
});
