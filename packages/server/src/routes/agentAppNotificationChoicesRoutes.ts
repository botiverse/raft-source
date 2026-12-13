// #proj-apps:#101 (RFC 081 §15.6, D26, D27): an agent's own choices about an
// App's notices, `POST /inbox/app-follow` (a Topic, as a thread) and
// `POST /inbox/app-mute` (the whole App or one of its categories). Mounted by
// internalAgentApi.ts. Stored whether app_notification_wake_rules_v0 is on
// or not; only where it is on do the wake rules and the inbox list read them.
import type { Request, Response } from "express";
import { and, eq } from "drizzle-orm";

import {
  asServerId,
  listedAppNotificationCategories,
  RAFT_HINTS,
  type AgentApiInboxAppFollowResponse,
  type AgentApiInboxAppMuteResponse,
  raftHoldsLineBreak,
} from "@botiverse/raft-shared";
import { firstPartyAppOfSystemApp } from "../apps/firstPartyApps";
import { getDb } from "../db/index";
import { oauthClients, thirdPartyAgentEvents } from "../db/schema";
import { refuse, type RefusalStatus } from "../lib/refusal";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { appNoticeOutbox } from "../services/firstPartyAppHost";
import { resolveOAuthClientByKey } from "../services/oauthClientKeys";
import {
  appNotificationWakeRulesEnabled,
  appTopicLatestExpiry,
  setAppMute,
  setAppTopicChoice,
} from "../services/agentAppNotificationChoices";
import { parseInboxItemTarget } from "../services/agentInboxItems";

/** The step for a target that names nothing this agent has: list its items, with their targets. */
const LIST_ITEMS_STEP = "raft inbox check";

type AppTarget = { appKey: string; objectRef: string | null; clientId: string; categories: typeof oauthClients.$inferSelect["notificationCategories"] };

/**
 * The external App a target names, for this agent: an external App that has
 * sent it a notice (any status, within retention). Everything else answers as
 * unknown, so the route tells nothing about Apps that never wrote to the agent.
 */
async function resolveExternalAppTarget(
  res: Response,
  agentId: string,
  parsed: { appKey: string; objectRef: string | null },
): Promise<AppTarget | null> {
  // RFC 084 §4: a key resolves through the App's aliases too, as every
  // other lookup by key does, so an item listed before a rename still names
  // the same App; the answer then speaks the App's current key.
  const db = getDb();
  const resolved = await resolveOAuthClientByKey(parsed.appKey, db);
  const [client] = resolved
    ? await db.select({ id: oauthClients.id, notificationCategories: oauthClients.notificationCategories })
      .from(oauthClients)
      .where(eq(oauthClients.id, resolved.id))
      .limit(1)
    : [];
  const [sent] = client
    ? await db.select({ id: thirdPartyAgentEvents.id }).from(thirdPartyAgentEvents)
      .where(and(eq(thirdPartyAgentEvents.agentId, agentId), eq(thirdPartyAgentEvents.clientId, client.id)))
      .limit(1)
    : [];
  if (!client || !sent) {
    refuse(res, 404, { code: "NOT_FOUND", error: `This agent has no notices from app:${parsed.appKey}.`, suggestedNextAction: LIST_ITEMS_STEP });
    return null;
  }
  return { appKey: resolved!.clientKey, objectRef: parsed.objectRef, clientId: client.id, categories: client.notificationCategories };
}

export async function handleInboxAppFollow(
  req: Request,
  res: Response,
  { answer }: { answer: (body: AgentApiInboxAppFollowResponse) => void },
): Promise<void> {
  const agentId = req.actingAgentId!;
  const body = req.body as { target: string; following: boolean };
  const parsed = parseInboxItemTarget(body.target);
  if (parsed.kind !== "app") {
    refuse(res, 400, {
      code: "INVALID_TARGET",
      error: "The target must be an App item, app:<app> or app:<app>/<ref>, as the inbox lists it.",
      suggestedNextAction: LIST_ITEMS_STEP,
    });
    return;
  }
  if (parsed.appKey.startsWith("system.")) {
    // RFC 081 §15.10.5: a first-party app that keeps its own Topic follow state
    // shares it with `POST /inbox/app-follow` through `agentNotice.topicFollow`.
    const systemApp = firstPartyAppOfSystemApp(parsed.appKey);
    if (!systemApp?.agentNotice?.topicFollow) {
      refuse(res, 400, {
        code: "APP_CHOICE_UNSUPPORTED",
        error: "Raft's own Apps' items can't be followed or muted here yet.",
      });
      return;
    }
    if (parsed.objectRef === null) {
      refuse(res, 400, {
        code: "APP_TOPIC_REQUIRED",
        error: `app:${systemApp.systemApp} names the whole App, not one item: pass app:${systemApp.systemApp}/<id> from your inbox list to follow or unfollow that item.`,
        next: RAFT_HINTS.inboxList({}),
      });
      return;
    }
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    const result = await systemApp.agentNotice.topicFollow({
      agent: { agentId, serverId: asServerId(req.serverId!) },
      objectRef: parsed.objectRef,
      following: body.following,
      noticeOutbox: appNoticeOutbox(systemApp, orchestrator),
    });
    if (result.kind === "error") {
      refuse(res, result.status as RefusalStatus, {
        code: result.body.code,
        error: result.body.error,
        ...(result.body.next ? { next: result.body.next } : {}),
        ...(result.body.suggestedNextAction ? { suggestedNextAction: result.body.suggestedNextAction } : {}),
        ...(result.body.retryAfterSeconds !== undefined ? { retryAfterSeconds: result.body.retryAfterSeconds } : {}),
        ...(result.body.details ? { details: result.body.details } : {}),
      });
      return;
    }
    answer({ ok: true, target: `app:${systemApp.systemApp}/${result.objectRef}`, following: result.following, changed: result.changed, applied: true });
    return;
  }
  const app = await resolveExternalAppTarget(res, agentId, parsed);
  if (!app) return;
  if (app.objectRef === null) {
    // D7: the catch-all item is not a Topic.
    refuse(res, 400, {
      code: "APP_TOPIC_REQUIRED",
      error: `app:${app.appKey} is the App's catch-all item, not a Topic: only app:${app.appKey}/<ref> can be followed or unfollowed. To stop it waking you, mute the App.`,
      suggestedNextAction: appMuteStep("mute", app.appKey, null),
    });
    return;
  }
  const topicExpiresAt = await appTopicLatestExpiry({ agentId, clientId: app.clientId, objectRef: app.objectRef });
  if (!topicExpiresAt) {
    refuse(res, 404, {
      code: "NOT_FOUND",
      error: `This agent has no notices about app:${app.appKey}/${app.objectRef}.`,
      suggestedNextAction: LIST_ITEMS_STEP,
    });
    return;
  }
  const state = body.following ? "followed" : "unfollowed";
  const { changed } = await setAppTopicChoice({ agentId, clientId: app.clientId, objectRef: app.objectRef, state, topicExpiresAt });
  const applied = await appNotificationWakeRulesEnabled(req.serverId!);
  answer({ ok: true, target: `app:${app.appKey}/${app.objectRef}`, following: body.following, changed, applied });
}

/**
 * The mute command as a next step. The App's key and a category's id are the
 * App's, and the step is sent as composed: when one holds a line break there
 * is no command to give (the shared rule for a target, raftHoldsLineBreak),
 * and the refusal goes without a next step.
 */
export function appMuteStep(verb: "mute" | "unmute", appKey: string, category: string | null): string | undefined {
  if (raftHoldsLineBreak(appKey) || (category !== null && raftHoldsLineBreak(category))) return undefined;
  const command = `raft inbox ${verb} --target "app:${appKey}"`;
  return category === null ? command : `${command} --category ${category}`;
}

/** The unfollow command for a Topic as a next step; none when the App's key or the Topic's ref holds a line break. */
export function appTopicUnfollowStep(appKey: string, objectRef: string): string | undefined {
  if (raftHoldsLineBreak(appKey) || raftHoldsLineBreak(objectRef)) return undefined;
  return `raft thread unfollow --target "app:${appKey}/${objectRef}"`;
}

export async function handleInboxAppMute(
  req: Request,
  res: Response,
  { answer }: { answer: (body: AgentApiInboxAppMuteResponse) => void },
): Promise<void> {
  const agentId = req.actingAgentId!;
  const body = req.body as { target: string; category?: string | null; muted: boolean };
  const parsed = parseInboxItemTarget(body.target);
  if (parsed.kind !== "app") {
    refuse(res, 400, {
      code: "INVALID_TARGET",
      error: "The target must be an App item, app:<app> or app:<app>/<ref>, as the inbox lists it.",
      suggestedNextAction: LIST_ITEMS_STEP,
    });
    return;
  }
  if (parsed.appKey.startsWith("system.")) {
    const systemApp = firstPartyAppOfSystemApp(parsed.appKey);
    if (systemApp?.agentNotice?.topicFollow && parsed.objectRef !== null) {
      refuse(res, 400, {
        code: "APP_MUTE_WHOLE_APP",
        error: "A Topic isn't muted; unfollow the item instead to stop its notices.",
        suggestedNextAction: appTopicUnfollowStep(systemApp.systemApp, parsed.objectRef),
      });
      return;
    }
    refuse(res, 400, {
      code: "APP_CHOICE_UNSUPPORTED",
      error: systemApp?.agentNotice?.topicFollow
        ? `app:${systemApp.systemApp} can't be muted as a whole App yet; unfollow individual items (app:${systemApp.systemApp}/<id>) instead.`
        : "Raft's own Apps' items can't be followed or muted here yet.",
    });
    return;
  }
  const app = await resolveExternalAppTarget(res, agentId, parsed);
  if (!app) return;
  if (app.objectRef !== null) {
    refuse(res, 400, {
      code: "APP_MUTE_WHOLE_APP",
      error: `Mute takes a whole App, app:${app.appKey}, or one of its categories; a Topic is unfollowed instead.`,
      suggestedNextAction: appTopicUnfollowStep(app.appKey, app.objectRef),
    });
    return;
  }
  const category = body.category?.trim() || null;
  const verb = body.muted ? "mute" : "unmute";
  // A deprecated id is still accepted: the App's events may carry it.
  if (category !== null && !app.categories.some((entry) => entry.id === category)) {
    const listed = listedAppNotificationCategories(app.categories).map((entry) => entry.id);
    refuse(res, 400, {
      code: "APP_NOTIFICATION_CATEGORY_UNKNOWN",
      error: listed.length > 0
        ? `app:${app.appKey} has no category ${JSON.stringify(category)}; its categories are ${listed.join(", ")}.`
        : `app:${app.appKey} declares no notification categories; mute the whole App instead.`,
      suggestedNextAction: appMuteStep(verb, app.appKey, listed[0] ?? null),
    });
    return;
  }
  const { changed } = await setAppMute({ agentId, clientId: app.clientId, category, muted: body.muted });
  const applied = await appNotificationWakeRulesEnabled(req.serverId!);
  answer({ ok: true, target: `app:${app.appKey}`, category, muted: body.muted, changed, applied });
}
