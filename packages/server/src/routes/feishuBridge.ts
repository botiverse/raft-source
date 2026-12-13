import type { Request, RequestHandler, Response } from "express";
import type { Server as SocketServer } from "socket.io";

import {
  feishuBridgeChannelPairChangeRequestSchema,
  feishuBridgeChannelPairRequestSchema,
  feishuBridgeChatsResponseSchema,
  feishuBridgeDisconnectRequestSchema,
  feishuBridgeEnableRequestSchema,
  feishuBridgeGroupMsgStatementRequestSchema,
  feishuBridgeGroupMsgStatementResponseSchema,
  feishuBridgeOutboundNotesResponseSchema,
  feishuBridgePairCheckRequestSchema,
  feishuBridgePairCheckResponseSchema,
  feishuBridgeProvisioningResponseSchema,
} from "@botiverse/raft-shared";

import { z } from "zod";

import { clientIpForRateLimit } from "../lib/clientIpForRateLimit";
import { refuse, type RefusalStatus } from "../lib/refusal";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import {
  FeishuBridgeError,
  type FeishuBridgeControlPlane,
  type FeishuBridgeErrorCode,
  type FeishuBridgeMutation,
  type FeishuBridgePairCheckMutation,
  type FeishuBridgeRequestAuthority,
} from "../services/feishuBridgeControlPlane";
import type { FeishuDeliveryAdmin } from "../services/feishuBridgeDeliveryAdmin";
import { FEISHU_INGRESS_UNAVAILABLE, type FeishuIngressHandler } from "../services/feishuBridgeIngress";
import * as messageService from "../services/messageService";
import { addTraceEvent } from "../tracing/semanticTrace";

// The Feishu bridge's settings API (design "飞书 bridge MVP" v5, 1.1-1.3, 7.1):
// literal routes under /api/im-bridges/feishu/provisioning, Feishu's own
// handlers and control plane (not the Slack bridge's). Behind
// `feishu_bridge_v0`: off answers 403 `feishu_bridge_disabled`, except the
// operations that only take something away (disconnect, unpair, pause), which
// stay open so a server can always leave. Not configured (no secret keyring)
// answers 503 for every route. Responses are no-store; a request's
// credentials are never echoed, logged or traced.

export interface FeishuBridgeRouteDependencies {
  controlPlane: FeishuBridgeControlPlane;
  isLaunchEnabled(input: { serverId: string }): Promise<boolean>;
  /** The event callback (services/feishuBridgeIngress.ts); absent answers 503. */
  ingress?: FeishuIngressHandler | null;
  /** F5b: outbound problems and the retry / skip decisions (services/feishuBridgeDeliveryAdmin.ts); absent answers 503. */
  deliveries?: FeishuDeliveryAdmin | null;
}

export interface FeishuBridgeRouteHandlers {
  load: RequestHandler;
  connect: RequestHandler;
  replaceCredentials: RequestHandler;
  disconnect: RequestHandler;
  listChats: RequestHandler;
  outboundNotes: RequestHandler;
  pair: RequestHandler;
  unpair: RequestHandler;
  pause: RequestHandler;
  resume: RequestHandler;
  /** F6b: check pairs waiting for their first enable (design 1.1 step 5). */
  preflight: RequestHandler;
  /** F6b: their first enable, with the owner's or admin's group_msg statement. */
  enable: RequestHandler;
  /** POST .../provisioning/group-msg-statement: the group_msg statement, once per connection (Tenny bcc9e2f2). */
  stateGroupMsgApproval: RequestHandler;
  /** POST /api/im-bridges/feishu/events/:endpointId (raw body; design 2.1). */
  receiveEvents: RequestHandler;
  /** GET /api/im-bridges/feishu/provisioning/deliveries (F5b: owner or admin). */
  listDeliveries: RequestHandler;
  /** POST /api/im-bridges/feishu/provisioning/deliveries/retry (F5b). */
  retryDelivery: RequestHandler;
  /** POST /api/im-bridges/feishu/provisioning/deliveries/skip (F5b). */
  skipDelivery: RequestHandler;
}

/** A person's decision on exactly one queue head, as the page showed it (F5b), with its risk acknowledged. */
const deliveryHead = {
  deliveryId: z.string().uuid(),
  bindingId: z.string().uuid(),
  bindingEpoch: z.number().int().positive(),
  expectedProviderAttempts: z.number().int().min(0),
  expectedLeaseGeneration: z.number().int().min(0),
  expectedKind: z.enum(["awaiting_authorization", "outcome_unknown", "failed"]),
};
const deliveryDecisionSchemas = {
  retry: z.object({ ...deliveryHead, duplicateRiskAcknowledged: z.literal(true) }).strict(),
  skip: z.object({ ...deliveryHead, dataLossAcknowledged: z.literal(true) }).strict(),
};

/** Status, public code and Raft's own sentence for each refusal; Feishu's text never reaches a client. */
const REFUSALS: Record<FeishuBridgeErrorCode, { status: RefusalStatus | 503; code: string; error: string }> = {
  not_authorized: { status: 403, code: "feishu_bridge_not_authorized", error: "Only a server owner or admin can change the Feishu connection." },
  invalid_request: { status: 400, code: "feishu_bridge_request_invalid", error: "This request is not valid for the Feishu connection. Check the fields and try again." },
  credentials_invalid: { status: 400, code: "feishu_credentials_invalid", error: "Feishu did not accept this App ID and App Secret. Check them in the Feishu developer console and try again." },
  bot_disabled: { status: 400, code: "feishu_bot_disabled", error: "The app's bot is not enabled. Turn on the bot capability in the Feishu developer console, publish a version, and try again." },
  permission_missing: { status: 400, code: "feishu_permission_missing", error: "The app is missing a permission Raft needs. Add the permissions listed in setup, publish a version, and try again." },
  app_already_registered: { status: 409, code: "feishu_app_already_registered", error: "This Feishu app is already connected to another Raft server. Use a different app, or disconnect it there first." },
  app_reserved_elsewhere: { status: 409, code: "feishu_app_reserved_elsewhere", error: "This Feishu app was connected to another Raft server before, and it is still reserved there. Use a different Feishu app for this server." },
  already_connected: { status: 409, code: "feishu_already_connected", error: "This server is already connected to a Feishu app. Disconnect it first, or replace its credentials." },
  not_connected: { status: 409, code: "feishu_not_connected", error: "This server is not connected to a Feishu app." },
  reauth_required: { status: 409, code: "feishu_reauth_required", error: "Feishu no longer accepts this app's credentials. Enter the current App Secret to continue." },
  state_changed: { status: 409, code: "feishu_state_changed", error: "The Feishu connection changed while you were editing it. Refresh and try again." },
  channel_unavailable: { status: 400, code: "feishu_channel_unavailable", error: "This Raft channel can't be paired. Choose a public or private channel you can open." },
  channel_already_bridged: { status: 409, code: "channel_already_bridged", error: "This Raft channel is already paired with another chat. Unpair it first." },
  chat_unavailable: { status: 400, code: "feishu_chat_unavailable", error: "This Feishu group can't be paired: the bot must be in it, and it must be a group inside your organization." },
  bot_not_in_chat: { status: 409, code: "feishu_bot_not_in_chat", error: "The bot isn't in this Feishu group. Add it back in Feishu, then resume." },
  membership_unverified: { status: 409, code: "feishu_membership_unverified", error: "Raft couldn't check whether the bot is in the Feishu group. Try again." },
  chat_already_paired: { status: 409, code: "feishu_chat_already_paired", error: "This Feishu group is already paired with another Raft channel." },
  rate_limited: { status: 429, code: "feishu_credentials_rate_limited", error: "Too many attempts to enter Feishu credentials. Wait a few minutes and try again." },
  pair_check_rate_limited: { status: 429, code: "feishu_pair_check_rate_limited", error: "Too many checks of Feishu groups. Wait a few minutes and try again." },
  callback_unverified: { status: 409, code: "feishu_callback_unverified", error: "Feishu has not verified the callback URL with the current Encrypt Key and Verification Token yet. Save the URL in the Feishu developer console again, then try again." },
  outbound_unavailable: { status: 409, code: "feishu_outbound_unavailable", error: "Raft can't send messages to Feishu yet, so syncing can't be turned on." },
  limiter_unavailable: { status: 503, code: "feishu_bridge_unavailable", error: "The Feishu connection is unavailable right now. Try again in a moment." },
  provider_unavailable: { status: 503, code: "feishu_provider_unavailable", error: "Feishu could not be reached. Try again in a moment." },
  secrets_unavailable: { status: 503, code: "feishu_bridge_unavailable", error: "The Feishu connection is unavailable right now. Try again in a moment." },
};

function noStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
}

function unavailable(res: Response): void {
  noStore(res);
  res.status(503).json({ ok: false, code: "feishu_bridge_unavailable", error: REFUSALS.limiter_unavailable.error });
}

function invalid(res: Response): void {
  noStore(res);
  refuse(res, 400, { code: REFUSALS.invalid_request.code, error: REFUSALS.invalid_request.error });
}

/** A Feishu refusal as the Feishu settings routes write it (also the channel-level IM bridge routes'). */
export function sendFeishuBridgeRefusal(error: FeishuBridgeError, res: Response): void {
  const refusal = REFUSALS[error.code];
  addTraceEvent("feishu_bridge.provisioning.rejected", { code: error.code });
  noStore(res);
  if (refusal.status === 503) {
    res.status(503).json({ ok: false, code: refusal.code, error: refusal.error });
    return;
  }
  if (refusal.status === 429 && error.retryAfterSeconds) res.setHeader("Retry-After", String(error.retryAfterSeconds));
  refuse(res, refusal.status, { code: refusal.code, error: refusal.error });
}

/** Show committed pairing notices in open clients. Never throws: they are already durable. */
export async function broadcastFeishuBridgeNotices(req: Request, mutation: Pick<FeishuBridgeMutation, "notices">, actorUserId: string): Promise<void> {
  const io = req.app.get("io") as SocketServer | undefined;
  const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
  if (!io || !orchestrator) return;
  for (const notice of mutation.notices) {
    try {
      await messageService.broadcastSystemMessage(io, orchestrator, notice.channelId, notice.content, {
        inboxFactPolicy: {
          mode: "record",
          producer: "im_bridge.feishu_pairing",
          reason: "channel members learn the channel's messages now sync, or stop syncing, with Feishu",
          causalActor: { type: "user", id: actorUserId },
        },
        persistedMessage: notice,
      });
    } catch (error) {
      addTraceEvent("feishu_bridge.pairing_notice.broadcast_failed", { reason: error instanceof Error ? error.name : "error" });
    }
  }
}

export function createFeishuBridgeRouteHandlers(dependencies?: FeishuBridgeRouteDependencies | null): FeishuBridgeRouteHandlers {
  const run = async (
    req: Request,
    res: Response,
    options: { requiresLaunch: boolean },
    operation: (controlPlane: FeishuBridgeControlPlane, authority: FeishuBridgeRequestAuthority) => Promise<unknown>,
    send: (value: unknown) => boolean,
  ): Promise<void> => {
    if (!dependencies) {
      unavailable(res);
      return;
    }
    if (!req.userId || !req.serverId) {
      invalid(res);
      return;
    }
    if (options.requiresLaunch) {
      let enabled = false;
      try {
        enabled = await dependencies.isLaunchEnabled({ serverId: req.serverId });
      } catch {
        enabled = false;
      }
      if (!enabled) {
        noStore(res);
        refuse(res, 403, { code: "feishu_bridge_disabled", error: "The Feishu bridge is not turned on for this server." });
        return;
      }
    }
    try {
      const result = await operation(dependencies.controlPlane, { serverId: req.serverId, requestingUserId: req.userId });
      noStore(res);
      if (!send(result)) unavailable(res);
    } catch (error) {
      if (error instanceof FeishuBridgeError) {
        sendFeishuBridgeRefusal(error, res);
        return;
      }
      // Only the error's kind: a message could carry query parameters.
      console.error("[feishu-bridge] provisioning operation failed", { name: error instanceof Error ? error.name : "unknown" });
      unavailable(res);
    }
  };

  const provisioning = (value: unknown, res: Response) => {
    const parsed = feishuBridgeProvisioningResponseSchema.safeParse(value);
    if (!parsed.success) return false;
    res.status(200).json(parsed.data);
    return true;
  };

  const mutation = (req: Request, res: Response) => (value: unknown) => {
    const result = value as FeishuBridgeMutation;
    if (!provisioning(result.response, res)) return false;
    void broadcastFeishuBridgeNotices(req, result, req.userId!);
    return true;
  };

  const pairCheck = (req: Request, res: Response) => (value: unknown) => {
    const result = value as FeishuBridgePairCheckMutation;
    const parsed = feishuBridgePairCheckResponseSchema.safeParse({ provisioning: result.response, results: result.results });
    if (!parsed.success) return false;
    res.status(200).json(parsed.data);
    void broadcastFeishuBridgeNotices(req, result, req.userId!);
    return true;
  };

  const pairChange = (kind: "unpair" | "pause" | "resume", requiresLaunch: boolean): RequestHandler => async (req, res) => {
    const parsed = feishuBridgeChannelPairChangeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      invalid(res);
      return;
    }
    await run(req, res, { requiresLaunch }, (controlPlane, authority) => controlPlane[kind]({ ...authority, ...parsed.data }), mutation(req, res));
  };

  const deliveryDecision = (kind: "retry" | "skip"): RequestHandler => async (req, res) => {
    const parsed = deliveryDecisionSchemas[kind].safeParse(req.body);
    if (!parsed.success) {
      invalid(res);
      return;
    }
    // A retry sends to Feishu again: only with the bridge on. A skip only takes something away.
    await run(req, res, { requiresLaunch: kind === "retry" }, async (_controlPlane, authority) => {
      const admin = dependencies?.deliveries;
      if (!admin) throw new FeishuBridgeError("secrets_unavailable");
      await admin[kind]({ ...authority, ...parsed.data });
      return { ok: true };
    }, (value) => {
      res.status(200).json(value);
      return true;
    });
  };

  return {
    listDeliveries: async (req, res) => {
      const after = typeof req.query.after === "string" && req.query.after.length <= 200 ? req.query.after : null;
      await run(req, res, { requiresLaunch: false }, async (_controlPlane, authority) => {
        const admin = dependencies?.deliveries;
        if (!admin) throw new FeishuBridgeError("secrets_unavailable");
        return admin.list({ ...authority, after });
      }, (value) => {
        res.status(200).json(value);
        return true;
      });
    },
    retryDelivery: deliveryDecision("retry"),
    skipDelivery: deliveryDecision("skip"),
    load: async (req, res) => {
      await run(req, res, { requiresLaunch: true }, (controlPlane, authority) => controlPlane.load(authority), (value) => provisioning(value, res));
    },
    // Credential entry: the body goes to the control plane unparsed, which checks the owner/admin role and
    // spends the rate limit before parsing it, so a malformed submission counts like any other attempt.
    connect: async (req, res) => {
      await run(req, res, { requiresLaunch: true }, (controlPlane, authority) => controlPlane.connect({ ...authority, request: req.body }), mutation(req, res));
    },
    replaceCredentials: async (req, res) => {
      await run(req, res, { requiresLaunch: true }, (controlPlane, authority) => controlPlane.replaceCredentials({ ...authority, request: req.body }), mutation(req, res));
    },
    disconnect: async (req, res) => {
      const parsed = feishuBridgeDisconnectRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        invalid(res);
        return;
      }
      await run(req, res, { requiresLaunch: false }, (controlPlane, authority) => controlPlane.disconnect({ ...authority, ...parsed.data }), mutation(req, res));
    },
    outboundNotes: async (req, res) => {
      // Only a page that asks (readScope=1) is told about the inbound read scope: an older page's strict parser
      // knows `im:resource` alone, and its answer must not change while it is still online (peng, Tenny #18045).
      const readScope = req.query.readScope === "1";
      // The same for the group member list's scope (#82).
      const membersScope = req.query.membersScope === "1";
      await run(req, res, { requiresLaunch: true }, (controlPlane, authority) => controlPlane.outboundNotes({ ...authority, readScope, membersScope }), (value) => {
        const parsed = feishuBridgeOutboundNotesResponseSchema.safeParse(value);
        if (!parsed.success) return false;
        res.status(200).json(parsed.data);
        return true;
      });
    },
    listChats: async (req, res) => {
      await run(req, res, { requiresLaunch: true }, (controlPlane, authority) => controlPlane.listChats(authority), (value) => {
        const parsed = feishuBridgeChatsResponseSchema.safeParse(value);
        if (!parsed.success) return false;
        res.status(200).json(parsed.data);
        return true;
      });
    },
    pair: async (req, res) => {
      const parsed = feishuBridgeChannelPairRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        invalid(res);
        return;
      }
      await run(req, res, { requiresLaunch: true }, (controlPlane, authority) => controlPlane.pair({ ...authority, ...parsed.data }), mutation(req, res));
    },
    preflight: async (req, res) => {
      const parsed = feishuBridgePairCheckRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        invalid(res);
        return;
      }
      await run(req, res, { requiresLaunch: true }, (controlPlane, authority) => controlPlane.preflight({ ...authority, ...parsed.data }), pairCheck(req, res));
    },
    enable: async (req, res) => {
      const parsed = feishuBridgeEnableRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        invalid(res);
        return;
      }
      await run(req, res, { requiresLaunch: true }, (controlPlane, authority) => controlPlane.enable({ ...authority, ...parsed.data }), pairCheck(req, res));
    },
    stateGroupMsgApproval: async (req, res) => {
      const parsed = feishuBridgeGroupMsgStatementRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        invalid(res);
        return;
      }
      const { expectedRegistrationId, expectedConnectionEpoch } = parsed.data;
      await run(req, res, { requiresLaunch: true }, (controlPlane, authority) => controlPlane.stateGroupMsgApproval({
        ...authority, expectedRegistrationId, expectedConnectionEpoch,
      }), (value) => {
        const response = feishuBridgeGroupMsgStatementResponseSchema.safeParse({ statement: value });
        if (!response.success) return false;
        res.status(200).json(response.data);
        return true;
      });
    },
    unpair: pairChange("unpair", false),
    pause: pairChange("pause", false),
    resume: pairChange("resume", true),
    // The callback answers Feishu, not a person: fixed JSON bodies from the ingress, no Raft session.
    receiveEvents: async (req, res) => {
      noStore(res);
      const ingress = dependencies?.ingress;
      if (!ingress) {
        res.status(503).type("application/json").send(FEISHU_INGRESS_UNAVAILABLE);
        return;
      }
      const result = await ingress({
        endpointId: String(req.params.endpointId ?? ""),
        rawBody: Buffer.isBuffer(req.body) ? req.body : null,
        headers: req.headers,
        clientIp: clientIpForRateLimit(req),
      });
      if (result.retryAfterSeconds) res.setHeader("Retry-After", String(result.retryAfterSeconds));
      res.status(result.status).type("application/json").send(result.body);
    },
  };
}
