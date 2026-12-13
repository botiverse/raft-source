// Personal voice dictation dictionary routes (#wg-live:#47):
// Mounted at `/api/voice/dictation/dictionary` with `requireAuth, requireVerified`
// (no `requireServer`), before `/api/voice`, so users can view, export, manage,
// and delete their personal vocabulary from global Account Settings.
//
// Feature-flag policy (`voice_dictation_dictionary_v0`):
// - `GET`, `DELETE /:entryId`, and `DELETE /` stay available even when the flag
//   is off so users always retain view, export, and deletion rights.
// - `POST` and `PATCH /settings` require `voice_dictation_dictionary_v0` to be
//   enabled (returning 404 `voice_dictation_dictionary_disabled` when off).
// - No separate guest restriction beyond authentication and the feature flag.
// - Dictionary term text is never logged or echoed in error responses.
import { Router, type Router as RouterType } from "express";
import {
  voiceDictationDictionaryEntryPathParamsSchema,
  voiceDictationDictionarySettingsPatchRequestSchema,
  voiceDictationDictionaryUpsertRequestSchema,
  type VoiceDictationDictionaryInvalidTermReason,
} from "@botiverse/raft-shared";
import { refuse } from "../lib/refusal";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import {
  clearVoiceDictationDictionary,
  deleteVoiceDictationDictionaryEntry,
  getVoiceDictationDictionary,
  isVoiceDictationDictionaryEnabled,
  resolveVerifiedOptionalDictionaryServerId,
  updateVoiceDictationDictionarySettings,
  upsertVoiceDictationDictionaryEntry,
} from "../services/voiceDictationDictionaryService";

const INVALID_TERM_MESSAGES: Readonly<Record<VoiceDictationDictionaryInvalidTermReason, string>> = {
  empty: "Dictionary term cannot be empty.",
  too_long: "Dictionary term can be at most 60 characters.",
  control_chars: "Dictionary term cannot contain control or formatting characters.",
  forbidden_chars: "Dictionary term cannot contain angle brackets, backticks, or commas.",
  too_many_words: "Dictionary term can contain at most 6 words.",
  not_useful: "Dictionary term must contain letters or numbers and cannot be a single ASCII character.",
};

function logDictionaryFailure(op: string, err: unknown): void {
  const safe = serializeErrorForLog(err);
  // Never log arbitrary error messages on dictionary routes in case an upstream
  // or driver exception embeds user-supplied term text.
  console.error(`[voice] dictation dictionary ${op} failed`, { name: safe.name });
}

export const voiceDictationDictionaryRouter: RouterType = Router();

voiceDictationDictionaryRouter.get("/", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const dictionary = await getVoiceDictationDictionary(req.userId!);
    res.status(200).json(dictionary);
  } catch (err) {
    logDictionaryFailure("get", err);
    res.status(500).json({ error: "Failed to load voice dictation dictionary." });
  }
});

voiceDictationDictionaryRouter.post("/", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const serverId = await resolveVerifiedOptionalDictionaryServerId(
      req.userId!,
      req.header("X-Server-Id") ?? undefined,
    );
    const enabled = await isVoiceDictationDictionaryEnabled({
      userId: req.userId!,
      serverId,
    });
    if (!enabled) {
      refuse(res, 404, {
        code: "voice_dictation_dictionary_disabled",
        error: "Personal voice dictation dictionary is not enabled.",
      });
      return;
    }

    const parsed = voiceDictationDictionaryUpsertRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      refuse(res, 400, {
        code: "invalid_request",
        error: "Invalid personal dictionary entry payload.",
      });
      return;
    }

    const result = await upsertVoiceDictationDictionaryEntry({
      userId: req.userId!,
      term: parsed.data.term,
      ...(parsed.data.source !== undefined ? { source: parsed.data.source } : {}),
    });

    if (result.ok) {
      res.status(result.created ? 201 : 200).json({
        entry: result.entry,
        created: result.created,
      });
      return;
    }
    if (result.code === "invalid_term") {
      refuse(res, 400, {
        code: "invalid_term",
        error: INVALID_TERM_MESSAGES[result.reason],
        details: { reason: result.reason },
      });
      return;
    }
    if (result.code === "auto_learn_disabled") {
      refuse(res, 409, {
        code: "auto_learn_disabled",
        error: "Automatic dictionary learning is turned off.",
      });
      return;
    }
    refuse(res, 409, {
      code: "dictionary_limit_reached",
      error: "Personal voice dictation dictionary limit reached.",
      details: { maxEntries: result.maxEntries },
    });
  } catch (err) {
    logDictionaryFailure("upsert", err);
    res.status(500).json({ error: "Failed to save voice dictation dictionary entry." });
  }
});

voiceDictationDictionaryRouter.patch("/settings", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const serverId = await resolveVerifiedOptionalDictionaryServerId(
      req.userId!,
      req.header("X-Server-Id") ?? undefined,
    );
    const enabled = await isVoiceDictationDictionaryEnabled({
      userId: req.userId!,
      serverId,
    });
    if (!enabled) {
      refuse(res, 404, {
        code: "voice_dictation_dictionary_disabled",
        error: "Personal voice dictation dictionary is not enabled.",
      });
      return;
    }

    const parsed = voiceDictationDictionarySettingsPatchRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      refuse(res, 400, {
        code: "invalid_request",
        error: "Provide at least one valid dictionary setting field.",
      });
      return;
    }

    const updated = await updateVoiceDictationDictionarySettings({
      userId: req.userId!,
      ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      ...(parsed.data.autoLearnEnabled !== undefined ? { autoLearnEnabled: parsed.data.autoLearnEnabled } : {}),
    });
    res.status(200).json(updated);
  } catch (err) {
    logDictionaryFailure("patch_settings", err);
    res.status(500).json({ error: "Failed to update voice dictation dictionary settings." });
  }
});

voiceDictationDictionaryRouter.delete("/", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const cleared = await clearVoiceDictationDictionary(req.userId!);
    res.status(200).json(cleared);
  } catch (err) {
    logDictionaryFailure("clear", err);
    res.status(500).json({ error: "Failed to clear voice dictation dictionary." });
  }
});

voiceDictationDictionaryRouter.delete("/:entryId", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const parsedParams = voiceDictationDictionaryEntryPathParamsSchema.safeParse(req.params);
    if (!parsedParams.success) {
      refuse(res, 404, {
        code: "dictionary_entry_not_found",
        error: "Dictionary entry not found.",
      });
      return;
    }
    const result = await deleteVoiceDictationDictionaryEntry({
      userId: req.userId!,
      entryId: parsedParams.data.entryId,
    });
    if (!result.ok) {
      refuse(res, 404, {
        code: "dictionary_entry_not_found",
        error: "Dictionary entry not found.",
      });
      return;
    }
    res.status(204).end();
  } catch (err) {
    logDictionaryFailure("delete", err);
    res.status(500).json({ error: "Failed to delete voice dictation dictionary entry." });
  }
});

// Terminate unmatched methods/subpaths under `/api/voice/dictation/dictionary`
// here so they never fall through to the server-scoped `/api/voice` mount.
voiceDictationDictionaryRouter.use((_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  refuse(res, 404, {
    code: "not_found",
    error: "Voice dictation dictionary route not found.",
  });
});
