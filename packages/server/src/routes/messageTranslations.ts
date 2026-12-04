import type { Request, Response } from "express";
import { normalizeTranslationLanguageCode } from "@botiverse/raft-shared";
import { translateMessagesBatch, type TranslationMode } from "../services/messageTranslationService";
import { getServerTranslationSettings } from "../services/serverService";
import { addTraceEvent } from "../tracing/semanticTrace";
import { refuse } from "../lib/refusal";
import { sendJsonServerError } from "./errorResponse";

const MAX_BATCH_SIZE = 200;

function parseMode(value: unknown): TranslationMode | null {
  return value === "auto" || value === "manual" ? value : null;
}

export async function messageTranslationBatchHandler(req: Request, res: Response): Promise<void> {
  try {
    const targetLanguage = typeof req.body?.targetLanguage === "string"
      ? normalizeTranslationLanguageCode(req.body.targetLanguage)
      : null;
    const mode = parseMode(req.body?.mode);
    const messageIds = Array.isArray(req.body?.messageIds)
      ? req.body.messageIds.filter((id: unknown): id is string => typeof id === "string")
      : null;

    if (!targetLanguage) {
      addTraceEvent("translation.skipped", {
        reason: "unsupported_language",
        mode: mode ?? "unknown",
        requested_count: messageIds?.length ?? 0,
      });
      refuse(res, 400, { code: "invalid_request", error: "targetLanguage must be a supported language tag" });
      return;
    }
    if (!mode) {
      refuse(res, 400, { code: "invalid_request", error: "mode must be auto or manual" });
      return;
    }
    if (!messageIds) {
      refuse(res, 400, { code: "invalid_request", error: "messageIds must be an array" });
      return;
    }
    if (messageIds.length > MAX_BATCH_SIZE) {
      refuse(res, 400, { code: "invalid_request", error: `messageIds exceeds maximum batch size of ${MAX_BATCH_SIZE}` });
      return;
    }

    const settings = await getServerTranslationSettings(req.serverId!);
    if (!settings?.translationEnabled) {
      addTraceEvent("translation.skipped", {
        reason: "server_disabled",
        target_language: targetLanguage,
        mode,
        requested_count: messageIds.length,
      });
      refuse(res, 403, { code: "translation_disabled", error: "Translation is disabled for this server" });
      return;
    }

    const results = await translateMessagesBatch({
      serverId: req.serverId!,
      userId: req.userId!,
      targetLanguage,
      mode,
      messageIds,
    });
    res.json({ results });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to translate messages", logPrefix: "Message translation batch error:", err });
  }
}
