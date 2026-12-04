// Channel mute hint (#wg-ax:#51): the membership side. A join, a leave or a
// removal, and an unmute, forget the agent's row for the channel, so its
// count starts again at its next delivery there (services/channelMuteHint.ts:
// a pair with no row starts at 1). Without this, a member that left for a
// month, or was muted for one, would come back to a count that includes
// everything it never received. Its own module (only the schema): the
// channel service calls it, and channelMuteHint.ts imports more.

import { and, eq } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agentChannelMuteHints } from "../db/schema";

/** One delete by primary key (no row: nothing). The executor is the caller's transaction. */
export async function forgetChannelMuteHintState(agentId: string, channelId: string, executor: DatabaseExecutor = getDb()): Promise<void> {
  await executor.delete(agentChannelMuteHints)
    .where(and(eq(agentChannelMuteHints.agentId, agentId), eq(agentChannelMuteHints.channelId, channelId)));
}
