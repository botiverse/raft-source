import type { Request, RequestHandler, Response } from "express";

import {
  imBridgeChannelLinkChangeRequestSchema,
  imBridgeChannelLinkRequestSchema,
  imBridgeChannelLinkResponseSchema,
  imBridgeChannelStateResponseSchema,
  imBridgeConversationsResponseSchema,
  isImBridgeProviderId,
} from "@botiverse/raft-shared";

import { ExternalAppControlPlaneError } from "../services/externalAppControlPlaneService";
import { FeishuBridgeError } from "../services/feishuBridgeControlPlane";
import type { ImBridgeAuthority } from "../services/imBridgeProviderRegistry";
import { ImBridgeError } from "../services/imBridgeProviderRegistry";
import type { ImBridgeChannelLinkResult, ImBridgeChannelLinks } from "../services/imBridgeChannelLinks";
import { broadcastFeishuBridgeNotices, sendFeishuBridgeRefusal } from "./feishuBridge";
import { noStore, sendImBridgeRefusal } from "./imBridges";
import { sendSlackBridgeControlPlaneRefusal } from "./slackBridge";

// One Raft channel's IM link, any provider (#botiverse-raft-IM-bridge:#87, ia-proposal §6.2; services/imBridgeChannelLinks.ts):
//   GET    /api/channels/:id/im-bridge                          the link and each provider's usability for this channel
//   GET    /api/channels/:id/im-bridge/conversations?provider=  the IM's conversations this channel could link (managers)
//   PUT    /api/channels/:id/im-bridge {provider, conversationId, replaces?}  pair + check + first enable, idempotent;
//          `replaces` {bindingId, bindingEpoch}: change the link the person saw, in one transaction (#87 option A)
//   DELETE /api/channels/:id/im-bridge {expectedBindingId?, expectedBindingEpoch?}  unlink (idempotent)
//   POST   /api/channels/:id/im-bridge/pause | resume {same}    only where the provider pauses one link
// The changes name the link the person saw (binding id and epoch); a link that is no longer that one answers 409
// `im_bridge_link_changed`. Every change acts on that one binding only (Slack included: no other pair is saved,
// checked or turned on with it).
// Mounted with the provider settings routes' middleware (app.ts). A provider's refusal keeps that provider's own
// code and sentence (routes/slackBridge.ts, routes/feishuBridge.ts); the shared ones are `im_bridge_*`.

export interface ImBridgeChannelRouteHandlers {
  state: RequestHandler;
  conversations: RequestHandler;
  link: RequestHandler;
  unlink: RequestHandler;
  pause: RequestHandler;
  resume: RequestHandler;
}

function unavailable(res: Response): void {
  sendImBridgeRefusal(new ImBridgeError("provider_unavailable"), res);
}

export function createImBridgeChannelRouteHandlers(links: ImBridgeChannelLinks | null): ImBridgeChannelRouteHandlers {
  const run = async <T>(
    req: Request,
    res: Response,
    operation: (links: ImBridgeChannelLinks, authority: ImBridgeAuthority, channelId: string) => Promise<T>,
    send: (value: T) => boolean,
  ): Promise<void> => {
    if (!links) {
      unavailable(res);
      return;
    }
    if (!req.userId || !req.serverId) {
      sendImBridgeRefusal(new ImBridgeError("invalid_request"), res);
      return;
    }
    try {
      const value = await operation(links, { serverId: req.serverId, requestingUserId: req.userId, now: new Date() }, String(req.params.id ?? ""));
      noStore(res);
      if (!send(value)) {
        console.error("[im-bridges] channel response did not match its schema");
        unavailable(res);
      }
    } catch (error) {
      if (error instanceof ImBridgeError) {
        sendImBridgeRefusal(error, res);
        return;
      }
      if (error instanceof FeishuBridgeError) {
        sendFeishuBridgeRefusal(error, res);
        return;
      }
      if (error instanceof ExternalAppControlPlaneError) {
        sendSlackBridgeControlPlaneRefusal(error, res);
        return;
      }
      // Only the error's kind: a provider's message can carry its own text.
      console.error("[im-bridges] channel operation failed", { name: error instanceof Error ? error.name : "unknown" });
      unavailable(res);
    }
  };

  const change = (req: Request, res: Response) => (result: ImBridgeChannelLinkResult) => {
    const parsed = imBridgeChannelLinkResponseSchema.safeParse({ outcome: result.outcome, waitingReason: result.waitingReason, link: result.link });
    if (!parsed.success) return false;
    res.status(200).json(parsed.data);
    // Committed system messages in the channel (Feishu's pairing notices): shown in open clients; never throws.
    if (result.notices.length > 0) void broadcastFeishuBridgeNotices(req, result, req.userId!);
    return true;
  };

  const changeLink = (kind: "unlink" | "pause" | "resume"): RequestHandler => async (req, res) => {
    const parsed = imBridgeChannelLinkChangeRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendImBridgeRefusal(new ImBridgeError("invalid_request"), res);
      return;
    }
    await run(req, res, (links, authority, channelId) => links[kind](authority, channelId, parsed.data), change(req, res));
  };

  return {
    state: async (req, res) => {
      await run(req, res, (links, authority, channelId) => links.state(authority, channelId), (value) => {
        const parsed = imBridgeChannelStateResponseSchema.safeParse(value);
        if (!parsed.success) return false;
        res.status(200).json(parsed.data);
        return true;
      });
    },
    conversations: async (req, res) => {
      const provider = req.query.provider;
      if (!isImBridgeProviderId(provider)) {
        sendImBridgeRefusal(new ImBridgeError("invalid_request"), res);
        return;
      }
      await run(req, res, (links, authority, channelId) => links.conversations(authority, channelId, provider), (conversations) => {
        const parsed = imBridgeConversationsResponseSchema.safeParse({ provider, conversations });
        if (!parsed.success) return false;
        res.status(200).json(parsed.data);
        return true;
      });
    },
    link: async (req, res) => {
      const parsed = imBridgeChannelLinkRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendImBridgeRefusal(new ImBridgeError("invalid_request"), res);
        return;
      }
      await run(req, res, (links, authority, channelId) => links.link(authority, channelId, parsed.data), change(req, res));
    },
    unlink: changeLink("unlink"),
    pause: changeLink("pause"),
    resume: changeLink("resume"),
  };
}
