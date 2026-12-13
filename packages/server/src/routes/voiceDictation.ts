// Composer voice dictation (#raft-feature-flag:#24): POST /api/voice/dictation/permits
// mints a single-use 60 s holt-live streaming dictation permit for the signed-in
// non-guest member, metered per (user, server, UTC day). Both initial start and
// 30 s renewals hit this route and re-check the flag and daily quota.
import { Router, type Router as RouterType } from "express";
import {
  voiceDictationFeedbackRequestSchema,
  voiceDictationPermitRequestSchema,
} from "@botiverse/raft-shared";
import { refuse } from "../lib/refusal";
import { requestIngress } from "../lib/requestIngress";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { getVoiceDictationClient, issueVoiceDictationPermit } from "../services/voiceDictationService";
import { submitVoiceDictationFeedback } from "../services/voiceFeedbackService";

export const voiceDictationRouter: RouterType = Router();

voiceDictationRouter.post("/dictation/permits", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const parsed = voiceDictationPermitRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    refuse(res, 400, { code: "invalid_request", error: "Invalid language, channelId, mode, or unexpected dictation field." });
    return;
  }
  try {
    const ingress = requestIngress(req);
    const host = req.get("host")?.trim();
    const requestOrigin = host ? `${req.protocol === "https" ? "https" : "http"}://${host}` : undefined;
    const rawOriginHeader = req.headers.origin;
    const browserOrigin = typeof rawOriginHeader === "string" ? rawOriginHeader : undefined;
    const result = await issueVoiceDictationPermit({
      serverId: req.serverId!,
      userId: req.userId!,
      ...(ingress.country ? { viewerCountry: ingress.country } : {}),
      ...(requestOrigin ? { requestOrigin } : {}),
      ...(browserOrigin ? { browserOrigin } : {}),
      ...(parsed.data.language ? { language: parsed.data.language } : {}),
      ...(parsed.data.channelId ? { channelId: parsed.data.channelId } : {}),
      ...(parsed.data.v !== undefined ? { version: parsed.data.v === 2 ? 2 : 1 } : {}),
      ...(parsed.data.mode !== undefined ? { mode: parsed.data.mode } : {}),
      ...(parsed.data.reusable !== undefined ? { reusable: parsed.data.reusable } : {}),
      ...(parsed.data.draftBefore !== undefined ? { draftBefore: parsed.data.draftBefore } : {}),
      ...(parsed.data.draftAfter !== undefined ? { draftAfter: parsed.data.draftAfter } : {}),
      ...(parsed.data.contactHints !== undefined ? { contactHints: parsed.data.contactHints } : {}),
    });
    if (result.ok) {
      res.status(201).json(result.issued);
      return;
    }
    if (result.code === "invalid_request") {
      refuse(res, 400, { code: "invalid_request", error: "Invalid language, channelId, mode, reusable, or unexpected dictation field." });
      return;
    }
    if (result.code === "voice_dictation_disabled") {
      refuse(res, 404, { code: "voice_dictation_disabled", error: "Voice dictation is not enabled on this Server." });
      return;
    }
    if (result.code === "voice_dictation_http_fallback_disabled") {
      refuse(res, 404, {
        code: "voice_dictation_http_fallback_disabled",
        error: "Voice dictation HTTP fallback is not enabled on this Server.",
      });
      return;
    }
    if (result.code === "voice_dictation_reusable_disabled") {
      refuse(res, 404, {
        code: "voice_dictation_reusable_disabled",
        error: "Reusable voice dictation permits are not enabled on this Server.",
      });
      return;
    }
    if (result.code === "dictation_rate_limited") {
      refuse(res, 429, {
        code: "dictation_rate_limited",
        error: "Too many dictation requests. Try again shortly.",
        retryAfterSeconds: result.retryAfterSeconds,
      });
      return;
    }
    if (result.code === "dictation_quota_exceeded") {
      refuse(res, 429, {
        code: "dictation_quota_exceeded",
        error: "Daily voice dictation limit reached.",
        retryAfterSeconds: result.retryAfterSeconds,
        details: result.version === 2
          ? {
            usedSeconds: result.usedSeconds,
            limitSeconds: result.limitSeconds,
            resetsAt: result.resetsAt,
          }
          : {
            used: result.used,
            limit: result.limit,
            resetsAt: result.resetsAt,
          },
      });
      return;
    }
    res.status(503).json({ code: "voice_dictation_unavailable", error: "Voice dictation isn't available right now." });
  } catch (err) {
    console.error("[voice] dictation permit failed", serializeErrorForLog(err));
    res.status(500).json({ error: "Failed to start voice dictation" });
  }
});

// Composer voice dictation quality metrics & feedback proxy (#wg-call:#6).
// Session ownership (`sessionId` = server-minted `permit.jti`), authoritative
// `trace_id`, `stream_url_source`, and `voice_feedback_sample_v0` sample
// stripping are all enforced server-side before forwarding to holt-live.
voiceDictationRouter.post("/dictation/feedback", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const parsed = voiceDictationFeedbackRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    refuse(res, 400, { code: "invalid_request", error: "Invalid voice dictation feedback payload." });
    return;
  }
  try {
    const ingress = requestIngress(req);
    const result = await submitVoiceDictationFeedback({
      serverId: req.serverId!,
      userId: req.userId!,
      sessionId: parsed.data.sessionId,
      ...(ingress.country ? { viewerCountry: ingress.country } : {}),
      ...(parsed.data.rating ? { rating: parsed.data.rating } : {}),
      ...(parsed.data.tags ? { tags: parsed.data.tags } : {}),
      ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
      ...(parsed.data.clientMetrics ? { clientMetrics: parsed.data.clientMetrics } : {}),
      ...(parsed.data.sample ? { sample: parsed.data.sample } : {}),
      client: getVoiceDictationClient(),
    });
    if (result.ok) {
      res.status(204).end();
      return;
    }
    if (result.code === "voice_dictation_disabled" || result.code === "voice_session_not_found") {
      refuse(res, 404, { code: result.code, error: "Voice dictation session not found." });
      return;
    }
    if (result.code === "voice_feedback_rate_limited") {
      res.setHeader("Retry-After", String(result.retryAfterSeconds));
      refuse(res, 429, {
        code: "voice_feedback_rate_limited",
        error: "Too many feedback submissions. Try again shortly.",
        retryAfterSeconds: result.retryAfterSeconds,
      });
      return;
    }
    res.status(503).json({ code: "voice_feedback_unavailable", error: "Voice feedback isn't available right now." });
  } catch (err) {
    console.error("[voice] dictation feedback failed", serializeErrorForLog(err));
    res.status(500).json({ error: "Failed to submit voice dictation feedback" });
  }
});
