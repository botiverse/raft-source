import { Router, type Request, type Response, type Router as RouterType } from "express";
import { UUID_RE } from "../lib/messageId";
import * as featureFlagService from "../services/featureFlagService";
import * as serverService from "../services/serverService";
import { sendJsonServerError } from "./errorResponse";
import { refuse } from "../lib/refusal";

export const featureFlagsRouter: RouterType = Router();

const FLAG_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const PLATFORMS = new Set<featureFlagService.FeatureFlagPlatform>(["web", "mobile"]);

function badRequest(res: Response, error: string) {
  refuse(res, 400, { code: "invalid_request", error });
}

function parseFlagKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return FLAG_KEY_RE.test(trimmed) ? trimmed : null;
}

function bodyObject(req: Request): Record<string, unknown> {
  return typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
    ? req.body as Record<string, unknown>
    : {};
}

featureFlagsRouter.post("/evaluate", async (req, res) => {
  try {
    const body = bodyObject(req);
    const rawKeys = Array.isArray(body.keys)
      ? body.keys
      : typeof body.key === "string"
        ? [body.key]
        : [];
    const keys = rawKeys.map(parseFlagKey);
    if (keys.length === 0 || keys.length > 50 || keys.some((key) => !key)) {
      badRequest(res, "keys must contain 1-50 valid feature flag keys");
      return;
    }

    const serverId = typeof body.serverId === "string" && UUID_RE.test(body.serverId)
      ? body.serverId
      : undefined;
    if (body.serverId !== undefined && !serverId) {
      badRequest(res, "serverId must be a valid UUID");
      return;
    }
    if (serverId && !(await serverService.isMember(serverId, req.userId!))) {
      refuse(res, 403, { code: "not_server_member", error: "Not a member of this server" });
      return;
    }

    const platform = typeof body.platform === "string" && PLATFORMS.has(body.platform as featureFlagService.FeatureFlagPlatform)
      ? body.platform as featureFlagService.FeatureFlagPlatform
      : undefined;
    if (body.platform !== undefined && !platform) {
      badRequest(res, "platform must be web or mobile");
      return;
    }

    // Lenient: unknown / malformed client facts count as "not reported" and never fail the request.
    const client = featureFlagService.parseFeatureFlagClientFacts(body);
    const uniqueKeys = [...new Set(keys as string[])];
    const evaluations = await featureFlagService.evaluateFeatureFlags(
      uniqueKeys.map((key) => ({ key, userId: req.userId!, serverId, platform, client })),
    );
    res.json({ evaluations });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to evaluate feature flags",
      logPrefix: "Feature flag evaluate error:",
      err,
    });
  }
});
