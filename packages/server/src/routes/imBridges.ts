import type { RequestHandler, Response } from "express";

import { imBridgesOverviewResponseSchema } from "@botiverse/raft-shared";

import { refuse, type RefusalStatus } from "../lib/refusal";
import { ImBridgeError, type ImBridgeErrorCode, type ImBridgeProviderRegistry } from "../services/imBridgeProviderRegistry";
import { addTraceEvent } from "../tracing/semanticTrace";

// IM bridges across providers (#botiverse-raft-IM-bridge:#87, ia-proposal §6.1): `GET /api/im-bridges`, the
// overview a settings page draws once for every provider. Each provider's own setup API stays under
// /api/im-bridges/<provider>. Mounted with the provider routes' middleware (app.ts); responses are no-store.

export interface ImBridgesRouteHandlers {
  /** GET /api/im-bridges: providers (flag, the caller's role, connection summary) and linked channels. */
  overview: RequestHandler;
}

export function noStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
}

function unavailable(res: Response): void {
  noStore(res);
  res.status(503).json({ ok: false, code: "im_bridges_unavailable", error: "IM bridges are unavailable right now. Try again in a moment." });
}

export const IM_BRIDGES_REFUSALS: Record<ImBridgeErrorCode, { status: RefusalStatus | 503; code: string; error: string }> = {
  not_authorized: { status: 403, code: "im_bridges_not_authorized", error: "Only server members who are not guests can see this server's IM bridges." },
  invalid_request: { status: 400, code: "im_bridges_request_invalid", error: "This request is not valid for IM bridges. Check the fields and try again." },
  manager_required: { status: 403, code: "im_bridge_manager_required", error: "Only a server owner or admin can change which IM a channel syncs with." },
  channel_not_found: { status: 404, code: "im_bridge_channel_not_found", error: "This channel was not found, or you can't open it." },
  channel_unavailable: { status: 409, code: "im_bridge_channel_unavailable", error: "This channel can't sync with an IM: choose a public or private channel that is not archived." },
  channel_already_linked: { status: 409, code: "im_bridge_channel_already_linked", error: "This channel already syncs with another IM conversation. Disconnect it first, then connect the new one." },
  provider_disabled: { status: 403, code: "im_bridge_provider_disabled", error: "This IM bridge is not turned on for this server." },
  provider_not_connected: { status: 409, code: "im_bridge_provider_not_connected", error: "This server is not connected to that IM yet. Connect it in Settings, IM bridges, first." },
  provider_unavailable: { status: 503, code: "im_bridge_provider_unavailable", error: "This IM bridge is unavailable right now. Try again in a moment." },
  not_linked: { status: 404, code: "im_bridge_not_linked", error: "This channel does not sync with an IM." },
  pause_unsupported: { status: 409, code: "im_bridge_pause_unsupported", error: "This IM's sync can't be paused for one channel. Disconnect the channel instead." },
  provider_needs_attention: {
    status: 409,
    code: "im_bridge_provider_needs_attention",
    error: "This IM's connection needs attention. Fix it on the connection page, then choose a conversation.",
  },
  link_changed: {
    status: 409,
    code: "im_bridge_link_changed",
    error: "This channel's link changed since you loaded it. Refresh and try again.",
  },
  conversation_linked_elsewhere: {
    status: 409,
    code: "im_bridge_conversation_linked_elsewhere",
    error: "That conversation already syncs with another channel. Choose another one.",
  },
  // Hidden from this connection or not there at all: one answer, never which (Tenny, peng #18680; Kirby's words).
  conversation_unavailable: {
    status: 409,
    code: "im_bridge_conversation_unavailable",
    error: "This conversation can't be connected. Choose another one.",
  },
  feishu_group_msg_statement_required: {
    status: 409,
    code: "feishu_group_msg_statement_required",
    error: "Confirm on the Feishu connection that Feishu approved the app's im:message.group_msg permission, then connect the channel.",
  },
};

export function sendImBridgeRefusal(error: ImBridgeError, res: Response): void {
  const refusal = IM_BRIDGES_REFUSALS[error.code];
  addTraceEvent("im_bridges.rejected", { code: error.code });
  noStore(res);
  if (refusal.status === 503) {
    res.status(503).json({ ok: false, code: refusal.code, error: refusal.error });
    return;
  }
  if (error.code === "link_changed" && error.reason === "connection_changed") {
    // The link is as it was; the new conversation's connection changed meanwhile (Kirby, #87): confirm it again.
    refuse(res, refusal.status, { code: refusal.code, error: CONNECTION_CHANGED_SENTENCE }, { reason: error.reason });
    return;
  }
  refuse(res, refusal.status, { code: refusal.code, error: refusal.error });
}

const CONNECTION_CHANGED_SENTENCE = "The Feishu connection was just updated. Confirm its access again before changing the link.";

export function createImBridgesRouteHandlers(registry: ImBridgeProviderRegistry | null): ImBridgesRouteHandlers {
  return {
    overview: async (req, res) => {
      if (!registry) {
        unavailable(res);
        return;
      }
      if (!req.userId || !req.serverId) {
        sendImBridgeRefusal(new ImBridgeError("invalid_request"), res);
        return;
      }
      try {
        const overview = await registry.overview({ serverId: req.serverId, requestingUserId: req.userId, now: new Date() });
        const parsed = imBridgesOverviewResponseSchema.safeParse(overview);
        if (!parsed.success) {
          console.error("[im-bridges] overview did not match its schema", { issues: parsed.error.issues.length });
          unavailable(res);
          return;
        }
        noStore(res);
        res.status(200).json(parsed.data);
      } catch (error) {
        if (error instanceof ImBridgeError) {
          sendImBridgeRefusal(error, res);
          return;
        }
        console.error("[im-bridges] overview failed", { name: error instanceof Error ? error.name : "unknown" });
        unavailable(res);
      }
    },
  };
}
