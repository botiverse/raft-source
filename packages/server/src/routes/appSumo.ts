import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import { refuse } from "../lib/refusal";
import { z } from "zod";
import { currentDate } from "@botiverse/raft-shared";
import { getDb, type Database } from "../db/index";
import { parseAppSumoClaimId } from "../services/appSumoContracts";
import { getAppSumoConfig, type AppSumoConfig } from "../services/appSumoConfig";
import { createAppSumoProvider, parseAppSumoWebhook, verifyAppSumoSignature } from "../services/appSumoProvider";
import { AppSumoConflict, receiveAppSumoEvent } from "../services/appSumoLifecycleService";
import { APP_SUMO_CLAIM_TTL_MS, bindAppSumoRedemption, getAppSumoRedemptionStatus, startAppSumoRedemption } from "../services/appSumoRedemptionService";
import { inspectStripeBillingForAppSumo } from "../services/billingService";

const cookieName = "__Host-raft_appsumo_claim";
function claimCookie(req: Request): string {
  const values = (req.headers.cookie ?? "").split(";").map((part) => part.trim()).filter((part) => part.startsWith(cookieName + "="));
  return values.length === 1 ? values[0].slice(cookieName.length + 1) : "";
}
function noStore(res: Response) { res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer"); }
/** Each refusal's sentence, for the person on the redeem page (the webhook's caller, AppSumo, reads the code). */
const CONFLICT_SENTENCES: Record<AppSumoConflict["code"], string> = {
  license_chain_conflict: "This AppSumo code's history doesn't match what Raft has on record, so it can't be redeemed. Contact Raft support.",
  license_already_bound: "This AppSumo code is already redeemed on another server.",
  paid_source_conflict: "This server already has a paid plan, so an AppSumo code can't be added to it. Choose another server.",
  owner_required: "Only a server's owner can redeem an AppSumo code on it. Choose a server you own.",
  license_not_active: "AppSumo hasn't confirmed this code as active yet. Try again in a few minutes.",
  claim_expired: "This redemption can't be used any more. Start it again from AppSumo.",
  stripe_checkout_pending: "This server has a checkout in progress. Finish or cancel it, then redeem the code again.",
  stripe_verification_unavailable: "Raft couldn't check this server's billing just now, so the code wasn't redeemed. Try again in a few minutes.",
};

function fail(res: Response, error: unknown) {
  if (error instanceof AppSumoConflict && error.code !== "stripe_verification_unavailable") {
    refuse(res, error.code === "owner_required" ? 403 : 409, { code: error.code, error: CONFLICT_SENTENCES[error.code] });
  } else if (error instanceof AppSumoConflict) {
    res.status(503).json({ code: error.code, error: CONFLICT_SENTENCES[error.code] });
  } else {
    res.status(503).json({ code: "appsumo_unavailable", error: "AppSumo redemption isn't available right now. Try again in a few minutes." });
  }
}
export function createAppSumoHandlers(dependencies: {
  db: () => Database;
  config: () => AppSumoConfig | null;
  now: () => Date;
  provider: typeof createAppSumoProvider;
  inspectStripe?: typeof inspectStripeBillingForAppSumo;
}) {
  return {
    async webhook(req: Request, res: Response) {
      noStore(res);
      // refusal-ok: AppSumo's webhook, answered to AppSumo (partner wire format), not a Raft client
      if (!Buffer.isBuffer(req.body)) { res.status(400).json({ code: "invalid_payload" }); return; }
      const event = parseAppSumoWebhook(req.body);
      // refusal-ok: AppSumo's webhook, answered to AppSumo (partner wire format), not a Raft client
      if (!event) { res.status(400).json({ code: "invalid_payload" }); return; }
      // Portal validation cannot create rows or grant access. It is deliberately
      // available before provider configuration; AppSumo generates OAuth credentials after validation.
      if (event.test) { res.json({ event: event.event, success: true }); return; }
      const config = dependencies.config();
      if (!config) { res.status(503).json({ code: "appsumo_not_configured" }); return; }
      if (!verifyAppSumoSignature({ rawBody: req.body, timestamp: req.get("X-Appsumo-Timestamp"),
        signature: req.get("X-Appsumo-Signature"), apiKey: config.apiKey, now: dependencies.now() })) {
        // refusal-ok: AppSumo's webhook, answered to AppSumo (partner wire format), not a Raft client
        res.status(401).json({ code: "invalid_signature" }); return;
      }
      try {
        await receiveAppSumoEvent({ db: dependencies.db(), productId: config.productId, event,
          requestDigest: createHash("sha256").update(req.body).digest("hex"), now: dependencies.now() });
        res.json({ event: event.event, success: true });
      } catch (error) { fail(res, error); }
    },
    async callback(req: Request, res: Response) {
      noStore(res);
      // AppSumo's setup probe is a GET without a payload; no claim is minted.
      if (Object.keys(req.query).length === 0) { res.status(200).json({ success: true }); return; }
      const config = dependencies.config();
      if (!config) { res.status(503).json({ code: "appsumo_not_configured" }); return; }
      const parsed = z.object({ code: z.string().min(1).max(2048).refine(value => !/\p{Cc}/u.test(value)) }).safeParse(req.query);
      if (!parsed.success) { refuse(res, 400, { code: "invalid_authorization", error: "The AppSumo authorization code is missing or malformed. Start the redemption again from AppSumo." }); return; }
      if (!config.clientId || !config.clientSecret) { res.status(503).json({ code: "appsumo_oauth_not_configured" }); return; }
      try {
        const provider = dependencies.provider(config);
        const token = await startAppSumoRedemption({ db: dependencies.db(), productId: config.productId, code: parsed.data.code,
          priorToken: claimCookie(req), now: dependencies.now, exchangeCode: provider.exchangeCode });
        res.cookie(cookieName, token, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: APP_SUMO_CLAIM_TTL_MS });
        res.redirect(303, new URL("/appsumo/redeem", config.appOrigin).href);
      } catch (error) { fail(res, error); }
    },
    async status(req: Request, res: Response) {
      noStore(res);
      if (!req.userId || req.actingAgentId || req.machineId || (req.principalKind && req.principalKind !== "user")) { refuse(res, 403, { code: "human_login_required", error: "Redeeming an AppSumo code needs a person signed in to Raft, not an agent or a Computer." }); return; }
      try { res.json(await getAppSumoRedemptionStatus({ db: dependencies.db(), token: claimCookie(req), userId: req.userId, now: dependencies.now() })); }
      catch (error) { fail(res, error); }
    },
    async bind(req: Request, res: Response) {
      noStore(res);
      const config = dependencies.config();
      if (!config) { res.status(503).json({ code: "appsumo_not_configured" }); return; }
      if (!req.userId || req.actingAgentId || req.machineId || (req.principalKind && req.principalKind !== "user")) { refuse(res, 403, { code: "human_login_required", error: "Redeeming an AppSumo code needs a person signed in to Raft, not an agent or a Computer." }); return; }
      if (req.get("Origin") !== config.appOrigin) { refuse(res, 403, { code: "invalid_origin", error: "This request did not come from the Raft app. Bind the AppSumo code from the Raft redeem page." }); return; }
      const parsed = z.object({ serverId: z.string().uuid(), claimId: z.string().uuid().transform(value => parseAppSumoClaimId(value)!) }).strict().safeParse(req.body);
      if (!parsed.success) { refuse(res, 400, { code: "invalid_binding", error: "The redeem page sent a request Raft couldn't read. Reload the page and try again." }); return; }
      try {
        res.json(await bindAppSumoRedemption({ db: dependencies.db(), token: claimCookie(req), ...parsed.data,
          userId: req.userId, now: dependencies.now(), inspectStripe: dependencies.inspectStripe ?? inspectStripeBillingForAppSumo }));
      } catch (error) { fail(res, error); }
    },
  };
}
export const appSumoHandlers = createAppSumoHandlers({ db: getDb, config: getAppSumoConfig, now: currentDate, provider: createAppSumoProvider });
