import { Router, type Request, type Router as RouterType } from "express";
import type { Server as SocketServer } from "socket.io";
import { currentDate } from "@botiverse/raft-shared";
import { accountSettingChanges } from "../services/notifications/accountSettingsEvents";
import { accountSettingsForClient, isFollowedThreadRepliesSwitchOn } from "../services/notifications/followedThreadRepliesSwitch";
import { badgeBreakdownAttrs, badgeSnapshotBody, loadNotificationBadges, type BadgeLoadDetail } from "../services/notifications/badge";
import * as notificationSettings from "../services/notifications/settings";
import { listAccountAppLogins, revokeAccountAppLogin } from "../services/oauthAccountLogin";
import { getProductEventSink } from "../services/productEventIngest";
import { recordServerProductEvent } from "../services/serverProductEvents";
import { sendJsonServerError } from "./errorResponse";
import { refuse } from "../lib/refusal";
import { addTraceEvent } from "../tracing/semanticTrace";

// The signed-in user's own account-level state. Mounted under /api/me with
// requireAuth + requireVerified (no server context).
export const meRouter: RouterType = Router();

/**
 * The person's own badge snapshot (badge single source of truth contract §6,
 * §7): `{ computedAt, total, byServer: [{ serverId, count, readSeq }] }`, the
 * same body as realtime `notification:badge`. No X-Server-Id and no serverId
 * parameter: every server the person currently belongs to with push mode not
 * `none` (loadNotificationBadges), counts only. Only the person's own session
 * may read it: agents have no badge, and an assistant acting as its owner, a
 * machine or an agent credential is refused.
 */
meRouter.get("/badge", async (req, res) => {
  if (!isPersonSession(req)) {
    refuse(res, 403, { code: "person_session_required", error: "Only the person's own session can read their badge." });
    return;
  }
  try {
    const userId = req.userId!;
    let detail: BadgeLoadDetail = {};
    let progress: number | undefined;
    const badge = (await loadNotificationBadges([userId], undefined, (_userId, _badge, loaded) => { detail = loaded; }, {
      observeBadgeProgress: (seq) => { progress = seq; },
    })).get(userId);
    // Telemetry only: the same breakdown attributes as the alert push
    // (badge_path=reconcile), so a reconcile that lowers an alert's badge
    // shows which term moved.
    addTraceEvent("notification.badge.reconcile", {
      badge_unavailable: badge === undefined,
      ...(badge ? { badge_version: badge.computedAt, badge_total: badge.total } : {}),
      ...(detail.omittedReason !== undefined ? { badge_omitted_reason: detail.omittedReason } : {}),
      ...badgeBreakdownAttrs("reconcile", detail.breakdown),
      ...(progress !== undefined ? { rw_progress_lower_bound: progress } : {}),
    });
    if (badge === undefined) {
      // RisingWave unreadable: no number rather than a wrong one; the client keeps its own.
      res.status(503).json({ code: "badge_unavailable", error: "The badge cannot be read right now." });
      return;
    }
    res.set("Cache-Control", "no-store");
    res.json(badgeSnapshotBody(badge));
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to get badge", logPrefix: "[Notifications] Failed to get badge:", err });
  }
});

/** A person's own session: not an agent credential, a machine or a Computer. */
function isPersonSession(req: Request): boolean {
  if (!req.userId) return false;
  if (req.machineId || req.actingAgentId || req.agentCredentialId) return false;
  return req.principalKind === undefined || req.principalKind === "user";
}

// Account notification settings plus every server's level
// (docs/contracts/notifications.md §2.1). While the followed-thread switch's
// flag is off for the person, every answer and the account frame leave
// `followedThreadReplies` out (followedThreadRepliesSwitch.ts).
meRouter.get("/notification-settings", async (req, res) => {
  try {
    const userId = req.userId!;
    const [settings, servers, switchOn] = await Promise.all([
      notificationSettings.getAccountNotificationSettings(userId),
      notificationSettings.listServerLevels(userId),
      isFollowedThreadRepliesSwitchOn(userId),
    ]);
    res.json({ settings: accountSettingsForClient(settings, switchOn), servers });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to get notification settings",
      logPrefix: "[Notifications] Failed to get account settings:",
      err,
    });
  }
});

meRouter.patch("/notification-settings", async (req, res) => {
  const now = currentDate();
  const parsed = notificationSettings.parseAccountSettingsPatch(req.body, now);
  if (!parsed.ok) {
    refuse(res, 400, { code: "invalid_request", error: parsed.error });
    return;
  }
  try {
    const userId = req.userId!;
    const switchOn = await isFollowedThreadRepliesSwitchOn(userId);
    // Flag off: the switch is not offered, so a client that still sends it
    // (an older bundle) is answered as for the rest of its patch; nothing of
    // it is written, and the stored value stays as it is.
    const patch = { ...parsed.patch };
    if (!switchOn) delete patch.followedThreadReplies;
    const result = await notificationSettings.updateAccountNotificationSettings(userId, patch);
    if (result.kind === "version_conflict") {
      // refusal-ok: error is the word version_conflict; top-level settings is the current state the web adopts on conflict (web notifications/notificationApi.ts)
      res.status(409).json({ error: "version_conflict", settings: accountSettingsForClient(result.settings, switchOn) });
      return;
    }
    if (result.changed) {
      notificationSettings.emitNotificationPrefsUpdated(req.app.get("io") as SocketServer | undefined, userId, {
        type: "account",
        settings: accountSettingsForClient(result.settings, switchOn),
      });
      // Which account-wide settings people change (#proj-analytics:fbb8f05c): every client
      // writes here; one event per setting this write changed. Account level, so no server.
      for (const properties of accountSettingChanges(result.previous, result.settings, now)) {
        void recordServerProductEvent(getProductEventSink(req.app), {
          event: "notification_settings_changed",
          userId,
          serverId: null,
          properties,
        });
      }
    }
    res.json({ settings: accountSettingsForClient(result.settings, switchOn) });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to update notification settings",
      logPrefix: "[Notifications] Failed to update account settings:",
      err,
    });
  }
});

// The Apps the person signed in to with their Raft account (account-mode Login
// with Raft, RFC 079 phase 3a design §3.2): each active account-mode consent,
// newest first, then each App that knows them through a successful card
// execute (`kind: "card"`, #proj-apps:#130). The person's own data; never cached.
meRouter.get("/app-logins", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const logins = await listAccountAppLogins(req.userId!);
    res.json(logins.map((login) => ({
      id: login.id,
      clientId: login.clientId,
      name: login.name,
      logoUrl: login.logoUrl,
      scopes: login.scopes,
      grantedAt: login.grantedAt.toISOString(),
      kind: login.kind,
    })));
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to list app logins",
      logPrefix: "[OAuth] Failed to list account-mode app logins:",
      err,
    });
  }
});

// Revokes everything one App holds of the person (its open requests, tokens
// and consents, on every Server and none; and what it knows of them through a
// card execute, for an App in either login mode). `:clientId` is the App's public
// client key, as the list gives it. Always 204, whether or not the key names
// an App or the person ever used it, so it tells nobody which Apps exist. No
// step-up: it only removes access.
meRouter.delete("/app-logins/:clientId", async (req, res) => {
  try {
    await revokeAccountAppLogin({ userId: req.userId!, clientKey: req.params.clientId });
    res.status(204).end();
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to revoke app login",
      logPrefix: "[OAuth] Failed to revoke an account-mode app login:",
      err,
    });
  }
});
