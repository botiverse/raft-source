import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Router, type Router as RouterType } from "express";
import { resolveTraceSampleRate, traceSampleKeys } from "@botiverse/raft-shared";
import { getDb } from "../db";
import { featureFlags } from "../db/schema";
import { UUID_RE } from "../lib/messageId";
import { refuse } from "../lib/refusal";
import {
  evaluateFeatureFlags,
  getFeatureFlagConfigVersion,
  isSelfHostedVoiceDictationAutoEnabled,
  parseFeatureFlagClientFacts,
  SELF_HOSTED_AUTO_VOICE_DICTATION_CLIENT_FLAGS,
} from "../services/featureFlagService";
import * as serverService from "../services/serverService";
import { sendJsonServerError } from "./errorResponse";

// A registered parent rate also controls these client traces when no leaf row exists.
const mobileTraces = [
  "mobile.thread_open", "mobile.frames.nav_transition", "mobile.frames.resume", "mobile.frames.scroll",
  "mobile.http_error", "mobile.ui_error", "mobile.webview", "mobile.web_container",
];

export const clientConfigRouter: RouterType = Router();
clientConfigRouter.get("/", async (req, res) => {
  res.set({
    "Cache-Control": "private, no-cache, no-store, must-revalidate",
    "CDN-Cache-Control": "no-store",
    "Cloudflare-CDN-Cache-Control": "no-store",
  });
  res.vary("Authorization");
  res.vary("Accept-Encoding");
  try {
    const { platform, serverId, clientOs, clientBuild, clientBuildType } = req.query;
    if (platform !== "web" && platform !== "mobile") {
      refuse(res, 400, { code: "invalid_request", error: "platform must be web or mobile" });
      return;
    }
    if (serverId !== undefined && (typeof serverId !== "string" || !UUID_RE.test(serverId))) {
      refuse(res, 400, { code: "invalid_request", error: "serverId must be a valid UUID" });
      return;
    }
    const userId = req.userId!;
    if (serverId && !(await serverService.isMember(serverId, userId))) {
      refuse(res, 403, { code: "not_server_member", error: "Not a member of this server" });
      return;
    }
    const client = parseFeatureFlagClientFacts({ os: clientOs, buildNumber: clientBuild, buildType: clientBuildType });
    const { defaults, evaluations, configVersion } = await getDb().transaction(async tx => {
      const rows = await tx.select({ key: featureFlags.key, defaultOn: featureFlags.clientDefaultOn })
        .from(featureFlags)
        .where(and(
          sql`${featureFlags.clientPlatforms} @> ${JSON.stringify([platform])}::jsonb`,
          serverId ? undefined : eq(featureFlags.randomizationUnit, "user"),
        ));
      const defaults = new Map(rows.map(row => [row.key, row.defaultOn]));
      const keysToEvaluate = rows.map(({ key }) => key);
      if (serverId && isSelfHostedVoiceDictationAutoEnabled()) {
        const missingCandidates = SELF_HOSTED_AUTO_VOICE_DICTATION_CLIENT_FLAGS.filter((key) => !defaults.has(key));
        if (missingCandidates.length > 0) {
          const existingRows = await tx
            .select({ key: featureFlags.key })
            .from(featureFlags)
            .where(inArray(featureFlags.key, missingCandidates));
          const existingKeys = new Set(existingRows.map((row) => row.key));
          for (const key of missingCandidates) {
            if (!existingKeys.has(key)) {
              defaults.set(key, false);
              keysToEvaluate.push(key);
            }
          }
        }
      }
      return {
        defaults,
        evaluations: await evaluateFeatureFlags(keysToEvaluate.map((key) => ({ key, userId, platform, client, serverId })), tx),
        configVersion: await getFeatureFlagConfigVersion(tx),
      };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    const flags: Record<string, boolean> = Object.create(null);
    const variants: Record<string, string> = Object.create(null);
    const traceSample: Record<string, number> = Object.create(null);
    const traces = new Set(platform === "mobile" ? mobileTraces : []);
    for (const { key, enabled, variant } of evaluations.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
      if (key === "trace_sample" || key.startsWith("trace_sample.")) {
        const name = key.slice("trace_sample.".length);
        if (name.startsWith(platform + ".") && !mobileTraces.some(trace => trace.startsWith(name + "."))) traces.add(name);
        continue;
      }
      if (enabled !== defaults.get(key)) flags[key] = enabled;
      if (variant !== undefined) variants[key] = variant;
    }
    for (const trace of [...traces].sort()) {
      if (!traceSampleKeys(trace).some(key => defaults.has(key))) continue;
      const rate = resolveTraceSampleRate(trace, evaluations, NaN);
      if (Number.isFinite(rate)) traceSample[trace] = rate;
    }
    const payload = { schemaVersion: 1, platform, serverId: serverId ?? null, flags, variants, traceSample };
    const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
    const opaqueTag = `"cc1:${digest}"`;
    res.set("ETag", `W/${opaqueTag}`);
    const validators = req.get("If-None-Match")?.split(",").map(tag => tag.trim());
    if (validators?.some(tag => tag === "*" || tag === opaqueTag || tag === `W/${opaqueTag}`)) {
      res.status(304).end();
      return;
    }
    res.json({ ...payload, configVersion });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to get client config", logPrefix: "Client config error:", err });
  }
});
