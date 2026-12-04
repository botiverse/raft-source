/**
 * #proj-apps:#101 (RFC 081 §15.6, §15.10.1): an agent's own choices about an
 * App's notices (agent_app_notification_choices): following or unfollowing a
 * Topic, muting the App or one of its categories. The wake rules
 * (appNotificationWakeRules.ts) read them when an event comes in; the inbox
 * list leaves unfollowed Topics out. Both only where
 * app_notification_wake_rules_v0 is on (appNotificationWakeRulesEnabled).
 */
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";

import { APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY, type AppNotificationCategory } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agentAppNotificationChoices, thirdPartyAgentEvents } from "../db/schema";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { evaluateFeatureFlag } from "./featureFlagService";
import { decideAppEventWake, type AppWakeDecision, type AppWakeDecisionInput } from "./appNotificationWakeRules";

/** A Topic choice is kept this long after the Topic's last event expires; then a reused ref is a new Topic (§15.10.1). */
export const APP_TOPIC_CHOICE_RETENTION_AFTER_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

/** Whether the wake rules are on for this server (an evaluation failure reads as off: `delivery` decides, as before). */
export async function appNotificationWakeRulesEnabled(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: APP_NOTIFICATION_WAKE_RULES_FEATURE_FLAG_KEY, serverId })).enabled === true;
  } catch (err) {
    console.error("[AppWakeRules] flag evaluation failed; reading it as off", serializeErrorForLog(err));
    return false;
  }
}

/** Whether a Topic row still counts: its Topic's events expired less than the retention ago. */
function topicChoiceLive(now: Date) {
  return gt(agentAppNotificationChoices.topicExpiresAt, new Date(now.getTime() - APP_TOPIC_CHOICE_RETENTION_AFTER_EXPIRY_MS));
}

export type AppWakeChoices = {
  /** The live Topic choice, or null (none, a lapsed one, or no ref). */
  topic: "followed" | "unfollowed" | null;
  /** A Topic row exists, lapsed or not: an event about it raises its expiry. */
  topicRowExists: boolean;
  mutes: { app: boolean; categories: Set<string> };
};

/** The agent's choices one event about (App, ref) needs, in one read of the unique indexes. */
export async function loadAppWakeChoices(input: {
  agentId: string;
  clientId: string;
  objectRef: string | null;
  now?: Date;
  executor?: DatabaseExecutor;
}): Promise<AppWakeChoices> {
  const now = input.now ?? new Date();
  const rows = await (input.executor ?? getDb()).select({
    kind: agentAppNotificationChoices.kind,
    state: agentAppNotificationChoices.state,
    category: agentAppNotificationChoices.category,
    topicExpiresAt: agentAppNotificationChoices.topicExpiresAt,
  })
    .from(agentAppNotificationChoices)
    .where(and(
      eq(agentAppNotificationChoices.agentId, input.agentId),
      eq(agentAppNotificationChoices.clientId, input.clientId),
      input.objectRef === null
        ? eq(agentAppNotificationChoices.kind, "mute")
        : or(
          eq(agentAppNotificationChoices.kind, "mute"),
          and(eq(agentAppNotificationChoices.kind, "topic"), eq(agentAppNotificationChoices.objectRef, input.objectRef)),
        ),
    ));
  const choices: AppWakeChoices = { topic: null, topicRowExists: false, mutes: { app: false, categories: new Set() } };
  const cutoff = now.getTime() - APP_TOPIC_CHOICE_RETENTION_AFTER_EXPIRY_MS;
  for (const row of rows) {
    if (row.kind === "mute") {
      if (row.category === null) choices.mutes.app = true;
      else choices.mutes.categories.add(row.category);
      continue;
    }
    choices.topicRowExists = true;
    if (row.topicExpiresAt && row.topicExpiresAt.getTime() > cutoff && (row.state === "followed" || row.state === "unfollowed")) {
      choices.topic = row.state;
    }
  }
  return choices;
}

/**
 * Follow or unfollow one Topic. `topicExpiresAt` is the latest expiry of its
 * events the caller knows of; a row's expiry only ever rises. A lapsed row is
 * overwritten (a reused ref is a new Topic). Answers whether the state changed.
 */
export async function setAppTopicChoice(input: {
  agentId: string;
  clientId: string;
  objectRef: string;
  state: "followed" | "unfollowed";
  topicExpiresAt: Date;
  now?: Date;
  executor?: DatabaseExecutor;
}): Promise<{ changed: boolean }> {
  const db = input.executor ?? getDb();
  const now = input.now ?? new Date();
  const before = await loadAppWakeChoices({ agentId: input.agentId, clientId: input.clientId, objectRef: input.objectRef, now, executor: db });
  await db.insert(agentAppNotificationChoices).values({
    agentId: input.agentId,
    clientId: input.clientId,
    kind: "topic",
    objectRef: input.objectRef,
    state: input.state,
    topicExpiresAt: input.topicExpiresAt,
    createdAt: now,
    updatedAt: now,
  }).onConflictDoUpdate({
    target: [agentAppNotificationChoices.agentId, agentAppNotificationChoices.clientId, agentAppNotificationChoices.objectRef],
    targetWhere: sql`kind = 'topic'`,
    set: {
      state: input.state,
      topicExpiresAt: sql`greatest(${agentAppNotificationChoices.topicExpiresAt}, excluded.topic_expires_at)`,
      updatedAt: now,
    },
  });
  return { changed: before.topic !== input.state };
}

/** An event about a Topic the agent has a row for: the row lives until 30 days after this event expires, at least. */
export async function raiseAppTopicChoiceExpiry(input: { agentId: string; clientId: string; objectRef: string; expiresAt: Date }): Promise<void> {
  await getDb().update(agentAppNotificationChoices)
    .set({ topicExpiresAt: sql`greatest(${agentAppNotificationChoices.topicExpiresAt}, ${input.expiresAt})` })
    .where(and(
      eq(agentAppNotificationChoices.agentId, input.agentId),
      eq(agentAppNotificationChoices.clientId, input.clientId),
      eq(agentAppNotificationChoices.kind, "topic"),
      eq(agentAppNotificationChoices.objectRef, input.objectRef),
    ));
}

/** Mute or unmute the whole App (`category` null) or one category. Answers whether anything changed. */
export async function setAppMute(input: {
  agentId: string;
  clientId: string;
  category: string | null;
  muted: boolean;
  now?: Date;
}): Promise<{ changed: boolean }> {
  const db = getDb();
  const now = input.now ?? new Date();
  const scope = and(
    eq(agentAppNotificationChoices.agentId, input.agentId),
    eq(agentAppNotificationChoices.clientId, input.clientId),
    eq(agentAppNotificationChoices.kind, "mute"),
    input.category === null ? isNull(agentAppNotificationChoices.category) : eq(agentAppNotificationChoices.category, input.category),
  );
  if (!input.muted) {
    const removed = await db.delete(agentAppNotificationChoices).where(scope).returning({ id: agentAppNotificationChoices.id });
    return { changed: removed.length > 0 };
  }
  const inserted = await db.insert(agentAppNotificationChoices).values({
    agentId: input.agentId,
    clientId: input.clientId,
    kind: "mute",
    state: "muted",
    category: input.category,
    createdAt: now,
    updatedAt: now,
  }).onConflictDoNothing().returning({ id: agentAppNotificationChoices.id });
  return { changed: inserted.length > 0 };
}

/** The agent's live unfollowed Topics, as `clientId\0objectRef` keys: the inbox list leaves them out. */
export async function unfollowedAppTopicKeys(agentId: string, now = new Date()): Promise<Set<string>> {
  const rows = await getDb().select({ clientId: agentAppNotificationChoices.clientId, objectRef: agentAppNotificationChoices.objectRef })
    .from(agentAppNotificationChoices)
    .where(and(
      eq(agentAppNotificationChoices.agentId, agentId),
      eq(agentAppNotificationChoices.kind, "topic"),
      eq(agentAppNotificationChoices.state, "unfollowed"),
      topicChoiceLive(now),
    ));
  return new Set(rows.map((row) => appTopicKey(row.clientId, row.objectRef!)));
}

export function appTopicKey(clientId: string, objectRef: string): string {
  return `${clientId}\0${objectRef}`;
}

/** Wakes of this App for this agent since `since` that got past its choices or the App's declaration (the D25 cap). */
export async function countPiercedAppWakes(input: { agentId: string; clientId: string; since: Date }): Promise<number> {
  const [row] = await getDb().select({ count: sql<number>`count(*)::int` })
    .from(thirdPartyAgentEvents)
    .where(and(
      eq(thirdPartyAgentEvents.agentId, input.agentId),
      eq(thirdPartyAgentEvents.clientId, input.clientId),
      eq(thirdPartyAgentEvents.wakePierced, true),
      gt(thirdPartyAgentEvents.createdAt, input.since),
    ));
  return row?.count ?? 0;
}

/** The latest expiry of the agent's events about one Topic (kept ones, any status), or null when it has none. */
export async function appTopicLatestExpiry(input: { agentId: string; clientId: string; objectRef: string }): Promise<Date | null> {
  const [row] = await getDb().select({ expiresAt: sql<Date | null>`max(${thirdPartyAgentEvents.expiresAt})` })
    .from(thirdPartyAgentEvents)
    .where(and(
      eq(thirdPartyAgentEvents.agentId, input.agentId),
      eq(thirdPartyAgentEvents.clientId, input.clientId),
      eq(thirdPartyAgentEvents.objectRef, input.objectRef),
    ));
  const value = row?.expiresAt;
  if (!value) return null;
  return value instanceof Date ? value : new Date(value);
}

/** Topic rows past their retention, deleted in bounded batches (the hourly maintenance tick). Returns rows deleted. */
export async function pruneLapsedAppTopicChoices(opts: { now?: Date; batchSize?: number; maxBatches?: number } = {}): Promise<number> {
  const cutoff = new Date((opts.now ?? new Date()).getTime() - APP_TOPIC_CHOICE_RETENTION_AFTER_EXPIRY_MS);
  const batchSize = opts.batchSize ?? 1000;
  const maxBatches = opts.maxBatches ?? 10;
  let total = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const deleted = await getDb().execute<{ id: string }>(sql`
      DELETE FROM ${agentAppNotificationChoices}
      WHERE id IN (
        SELECT id FROM ${agentAppNotificationChoices}
        WHERE kind = 'topic' AND topic_expires_at <= ${cutoff}
        ORDER BY topic_expires_at
        LIMIT ${batchSize}
      )
      RETURNING id`);
    total += deleted.rows.length;
    if (deleted.rows.length < batchSize) break;
  }
  return total;
}

export type IncomingAppEventWake = {
  /** What the wake rules decide now (steps 1-2): applied only where the flag is on. */
  decision: AppWakeDecision;
  /** What step 3 would decide: recorded for every event, flag on or off. */
  shadow: AppWakeDecision;
  choices: AppWakeChoices;
};

/**
 * The wake rules for one incoming App event (RFC 081 §15.5): the agent's
 * choices and, when the event names a category, the App's declarations are
 * read once; the cap's count only when a decision would get past them.
 * Decides both the rollout result and the shadow step-3 result. Writes
 * nothing: the route applies a follow only for a new event where the flag is on.
 */
export async function decideIncomingAppEventWake(input: {
  agentId: string;
  clientId: string;
  event: Omit<AppWakeDecisionInput["event"], "hasObjectRef"> & { objectRef: string | null };
  declaredCategories: () => Promise<readonly AppNotificationCategory[]>;
  now?: Date;
}): Promise<IncomingAppEventWake> {
  const now = input.now ?? new Date();
  const choices = await loadAppWakeChoices({ agentId: input.agentId, clientId: input.clientId, objectRef: input.event.objectRef, now });
  const categories = input.event.category !== null ? await input.declaredCategories() : [];
  const base = {
    event: {
      relation: input.event.relation,
      category: input.event.category,
      objectState: input.event.objectState,
      delivery: input.event.delivery,
      hasObjectRef: input.event.objectRef !== null,
    },
    topic: choices.topic,
    mutes: choices.mutes,
    categories,
  } satisfies Omit<AppWakeDecisionInput, "piercedWakesLastHour" | "step">;
  let decision = decideAppEventWake({ ...base, piercedWakesLastHour: 0, step: "rollout" });
  let shadow = decideAppEventWake({ ...base, piercedWakesLastHour: 0, step: "step3" });
  if (decision.pierced || shadow.pierced) {
    const piercedWakesLastHour = await countPiercedAppWakes({
      agentId: input.agentId,
      clientId: input.clientId,
      since: new Date(now.getTime() - 60 * 60 * 1000),
    });
    decision = decideAppEventWake({ ...base, piercedWakesLastHour, step: "rollout" });
    shadow = decideAppEventWake({ ...base, piercedWakesLastHour, step: "step3" });
  }
  return { decision, shadow, choices };
}
