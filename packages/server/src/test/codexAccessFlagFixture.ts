import { getDb } from "../db/index";
import { featureFlagRules, featureFlags } from "../db/schema";
import { CODEX_ACCESS_FEATURE_FLAG_KEY } from "../services/featureFlagService";

/** Task #113: turn codex_access_v0 on for one server (the flag row, default off, and a server allow rule). */
export async function enableCodexAccessForServer(serverId: string): Promise<void> {
  const db = getDb();
  await db.insert(featureFlags).values({
    key: CODEX_ACCESS_FEATURE_FLAG_KEY,
    randomizationUnit: "server",
    defaultEnabled: false,
    salt: CODEX_ACCESS_FEATURE_FLAG_KEY,
  }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({
    flagKey: CODEX_ACCESS_FEATURE_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
  });
}
