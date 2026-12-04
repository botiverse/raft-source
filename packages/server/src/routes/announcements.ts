import { sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { streamStorageResponse } from "../services/storageResponseStream";
import { getDirectUploadStorage, isStorageNotFoundError } from "../services/storageService";
import {
  Router,
  type Router as RouterType,
} from "express";
import { ANNOUNCEMENT_SIDEBAR_STACK_MAX, asServerId, currentTimeMs } from "@botiverse/raft-shared";
import type { Server as SocketServer } from "socket.io";
import { requireAuth, requireVerified } from "../middleware/auth";
import { UUID_RE } from "../lib/messageId";
import { refuse } from "../lib/refusal";
import * as announcementService from "../services/announcementService";
import { parseRaftAppClient, requestClientPlatform } from "../services/productEventContext";

export const announcementRouter: RouterType = Router();

/** 401 when a route behind requireAuth has no user: the auth middleware's own answer. */
const ANNOUNCEMENT_SESSION_REQUIRED_REFUSAL = { code: "session_required", error: "Authentication required" } as const;
const ANNOUNCEMENT_SERVER_ID_INVALID_REFUSAL = { code: "invalid_input", error: "server_id must be a Server UUID" } as const;
const ANNOUNCEMENT_AFTER_INVALID_REFUSAL = { code: "invalid_input", error: "after must be an announcement UUID" } as const;
/** The same answer for a malformed id, an unknown image and one not yet published, so a draft's asset can't be probed. */
const ANNOUNCEMENT_IMAGE_NOT_FOUND_REFUSAL = { code: "announcement_image_not_found", error: "Announcement image not found" } as const;

export function emitAnnouncementInvalidation(io: SocketServer | undefined, announcementId: string): void {
  // Socket delivery is only a nudge. Eligibility, onboarding suppression,
  // expiry, and dismissal are always re-read from the server.
  io?.emit("announcement:new", { announcementId });
}

export async function publishAndBroadcast(
  io: SocketServer,
  params: {
    title: string;
    pages: announcementService.AnnouncementPage[];
    startsAt?: Date | null;
    endsAt?: Date | null;
  },
): Promise<announcementService.Announcement> {
  const announcement = await announcementService.publish(params);
  if (new Date(announcement.startsAt).getTime() <= currentTimeMs()) {
    emitAnnouncementInvalidation(io, announcement.id);
  }
  return announcement;
}

announcementRouter.get("/active", requireAuth, requireVerified, async (req, res) => {
  const userId = req.userId;
  if (!userId) {
    refuse(res, 401, ANNOUNCEMENT_SESSION_REQUIRED_REFUSAL);
    return;
  }
  const rawServer = req.query.server_id;
  if (rawServer !== undefined && (typeof rawServer !== "string" || !UUID_RE.test(rawServer))) {
    refuse(res, 400, ANNOUNCEMENT_SERVER_ID_INVALID_REFUSAL);
    return;
  }
  const serverId = typeof rawServer === "string" ? asServerId(rawServer.toLowerCase()) : undefined;
  const rawAfter = req.query.after;
  if (rawAfter !== undefined && typeof rawAfter !== "string") {
    refuse(res, 400, ANNOUNCEMENT_AFTER_INVALID_REFUSAL);
    return;
  }
  const afterAnnouncementId = rawAfter?.trim() || undefined;
  if (afterAnnouncementId && !UUID_RE.test(afterAnnouncementId)) {
    refuse(res, 400, ANNOUNCEMENT_AFTER_INVALID_REFUSAL);
    return;
  }
  // Optional and additive: clients that omit it keep the one-row contract.
  const rawSidebarLimit = req.query.sidebar_limit;
  const sidebarLimit = rawSidebarLimit === undefined ? 1 : Number(rawSidebarLimit);
  if (!Number.isInteger(sidebarLimit) || sidebarLimit < 1 || sidebarLimit > ANNOUNCEMENT_SIDEBAR_STACK_MAX) {
    refuse(res, 400, { code: "invalid_input", error: `sidebar_limit must be an integer from 1 to ${ANNOUNCEMENT_SIDEBAR_STACK_MAX}` });
    return;
  }
  const items = await announcementService.listUndismissedForUser(
    userId,
    req.sessionFamilyId,
    undefined,
    afterAnnouncementId,
    serverId,
    // Coarse platform/build only; the raw User-Agent is not kept (productEventContext.ts).
    parseRaftAppClient(req.get("user-agent")),
    sidebarLimit,
    announcementService.announcementRulePlatform(requestClientPlatform(req.get("x-raft-client-platform"), req.get("user-agent"))),
  );
  res.json({ announcements: items });
});

announcementRouter.post("/:id/dismiss", requireAuth, requireVerified, async (req, res) => {
  const userId = req.userId;
  if (!userId) {
    refuse(res, 401, ANNOUNCEMENT_SESSION_REQUIRED_REFUSAL);
    return;
  }
  const rawServer = req.query.server_id;
  if (rawServer !== undefined && (typeof rawServer !== "string" || !UUID_RE.test(rawServer))) {
    refuse(res, 400, ANNOUNCEMENT_SERVER_ID_INVALID_REFUSAL);
    return;
  }
  const serverId = typeof rawServer === "string" ? asServerId(rawServer.toLowerCase()) : undefined;
  const ok = await announcementService.dismiss(
    userId,
    req.params.id as string,
    undefined,
    serverId,
    parseRaftAppClient(req.get("user-agent")),
    announcementService.announcementRulePlatform(requestClientPlatform(req.get("x-raft-client-platform"), req.get("user-agent"))),
  );
  if (!ok) {
    refuse(res, 404, { code: "announcement_not_found", error: "Announcement not found" });
    return;
  }
  res.json({ ok: true });
});

// Anonymous delivery is allowed only after the owning announcement has actually
// been published and reached its start time. Draft bytes stay in private storage.
announcementRouter.get("/images/:id", async (req, res) => {
  const id = req.params.id as string;
  if (!UUID_RE.test(id)) { refuse(res, 404, ANNOUNCEMENT_IMAGE_NOT_FOUND_REFUSAL); return; }
  const result = await getDb().execute(sql`
    SELECT asset.storage_key, asset.content_type
    FROM announcement_image_assets asset
    WHERE asset.id = ${id}::uuid AND asset.deleting_at IS NULL AND EXISTS (
      SELECT 1 FROM announcements a
      CROSS JOIN LATERAL json_each(a.localized_content) locale
      WHERE locale.value->'image'->>'assetId' = ${id}
      AND a.deleted_at IS NULL AND a.published_at IS NOT NULL AND a.starts_at <= now()
    )
  `);
  const row = result.rows[0] as { storage_key: string; content_type: string } | undefined;
  if (!row) { refuse(res, 404, ANNOUNCEMENT_IMAGE_NOT_FOUND_REFUSAL); return; }
  const storage = getDirectUploadStorage();
  if (!storage) { res.sendStatus(503); return; }
  try {
    const body = await storage.get(row.storage_key);
    res.setHeader("Content-Type", row.content_type);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    await streamStorageResponse(body, res);
  } catch (error) { if (!res.headersSent) res.sendStatus(isStorageNotFoundError(error) ? 404 : 503); else res.destroy(); }
});
