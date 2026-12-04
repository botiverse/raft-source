import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { channelConversionJobs } from "../db/schema";
import { assertChannelConversionWritable, ChannelConversionInProgressError } from "./channelConversionFenceService";
import { conversionJobView } from "./channelConversionService";

// The job view's blocksSending is the writer fence's rule for that job, for
// every phase and status (and a failure that restored the source): a client
// is told it can send exactly when the server would take the write.

test("blocksSending equals what assertChannelConversionWritable does, for every phase x status", async ({ seed }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner], name: "blocks-sending" });
  const [job] = await getDb().insert(channelConversionJobs).values({
    serverId: server.id, sourceChannelId: channel.id, sourceChannelType: "channel", createdByUserId: owner.id, status: "done", phase: "done",
  }).returning();
  const phases = channelConversionJobs.phase.enumValues;
  const statuses = channelConversionJobs.status.enumValues;
  assert.ok(phases.includes("online_switched") && phases.includes("online_move") && phases.includes("verify"));
  const seen = { refused: 0, admitted: 0 };
  for (const phase of phases) {
    for (const status of statuses) {
      for (const progress of [{}, { rollbackState: "restored" }] as Array<Record<string, unknown>>) {
        const [row] = await getDb().update(channelConversionJobs).set({ phase, status, progress })
          .where(eq(channelConversionJobs.id, job!.id)).returning();
        const refused = await assertChannelConversionWritable(channel.id).then(() => false, (error: unknown) => {
          if (error instanceof ChannelConversionInProgressError) return true;
          throw error;
        });
        assert.equal(conversionJobView(row!).blocksSending, refused, `${phase} / ${status} / ${JSON.stringify(progress)}`);
        seen[refused ? "refused" : "admitted"] += 1;
      }
    }
  }
  assert.ok(seen.refused > 0 && seen.admitted > 0, "both outcomes occur");
  // The cases the online move depends on, by name.
  for (const [phase, status, blocks] of [
    ["online_move", "running", false], ["online_moved", "running", false], ["online_cancel", "running", false],
    ["online_switched", "running", false], ["online_switched", "failed", false], ["verify", "running", true], ["online_move", "failed", true],
  ] as const) {
    assert.equal(conversionJobView({ id: job!.id, status, phase, progress: {}, error: null }).blocksSending, blocks, `${phase} / ${status}`);
  }
});
