// Settings › Voice dictation › Personal dictionary (#wg-live:#47):
// Account-scoped vocabulary synced across devices, with local-only edit-learning
// opt-in, wrapping chips in a raft-ui ScrollArea, and flag-off read-only cleanup
// so users always retain deletion rights over saved terms.
import { useCallback, useEffect, useState } from "react";
import type { ChangeEvent, FormEvent, MouseEvent } from "react";
import { useIntl } from "react-intl";
import { X } from "lucide-react";
import {
  Button,
  Input,
  ListRow,
  ListRowBody,
  ListRowDescription,
  ListRowGroup,
  ListRowTitle,
  ScrollArea,
  Skeleton,
  Spinner,
  Switch,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import {
  normalizeVoiceDictationDictionaryKey,
  validateVoiceDictationDictionaryTerm,
} from "@botiverse/raft-shared/src/voiceDictationDictionary";
import ConfirmDialog from "../../../components/ConfirmDialog";
import { ImmediateSaveStatus, useImmediateSave } from "../../../components/settings/ImmediateSetting";
import Banner from "../../../components/ui/Banner";
import SectionHeader from "../../../components/ui/SectionHeader";
import { useAuthStore } from "../../../store/authStore";
import {
  useServerFeatureFlag,
  VOICE_DICTATION_DICTIONARY_FLAG_KEY,
} from "../../../store/serverFeatureFlags";
import {
  formatVoiceDictationDictionaryApiError,
  formatVoiceDictationDictionaryInvalidTermReason,
  useVoiceDictationDictionaryStore,
} from "../../composer/voiceDictationDictionaryStore";

export interface PersonalDictionaryVoiceDictationCardProps {
  /** Optional DI seam for tests and visual proofs. */
  flagEnabled?: boolean;
  /** Optional DI seam to skip automatic mount fetch when store is pre-seeded. */
  skipAutoLoad?: boolean;
}

export function PersonalDictionaryVoiceDictationCard({
  flagEnabled: flagEnabledOverride,
  skipAutoLoad = false,
}: PersonalDictionaryVoiceDictationCardProps = {}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const serverFlag = useServerFeatureFlag(VOICE_DICTATION_DICTIONARY_FLAG_KEY);
  const flagEnabled = flagEnabledOverride ?? serverFlag.enabled;
  const userId = useAuthStore((s) => s.user?.id ?? null);

  const status = useVoiceDictationDictionaryStore((s) => s.status);
  const settings = useVoiceDictationDictionaryStore((s) => s.settings);
  const entries = useVoiceDictationDictionaryStore((s) => s.entries);
  const limits = useVoiceDictationDictionaryStore((s) => s.limits);
  const ensureLoaded = useVoiceDictationDictionaryStore((s) => s.ensureLoaded);
  const addTerm = useVoiceDictationDictionaryStore((s) => s.addTerm);
  const deleteEntry = useVoiceDictationDictionaryStore((s) => s.deleteEntry);
  const clearAll = useVoiceDictationDictionaryStore((s) => s.clearAll);
  const updateSettings = useVoiceDictationDictionaryStore((s) => s.updateSettings);

  const [draftTerm, setDraftTerm] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [clearDialogOpen, setClearDialogOpen] = useState(false);

  const enabledSave = useImmediateSave();
  const autoLearnSave = useImmediateSave();

  useEffect(() => {
    if (skipAutoLoad || !userId) return;
    const isAlreadyReady = useVoiceDictationDictionaryStore.getState().status === "ready";
    void ensureLoaded({ force: true, quiet: isAlreadyReady });
  }, [ensureLoaded, skipAutoLoad, userId]);

  const handleRetryLoad = useCallback(() => {
    void ensureLoaded({ force: true });
  }, [ensureLoaded]);

  const handleToggleEnabled = useCallback((nextEnabled: boolean) => {
    void enabledSave.run(
      async () => {
        const result = await updateSettings({ enabled: nextEnabled });
        if (!result.ok) {
          throw new Error(formatVoiceDictationDictionaryApiError(result.error, intl, limits));
        }
      },
      (err) => (err instanceof Error && err.message
        ? err.message
        : formatMessage({ id: "settings.voiceDictation.dictionary.saveFailed" })),
    );
  }, [enabledSave, formatMessage, intl, limits, updateSettings]);

  const handleToggleAutoLearn = useCallback((nextAutoLearn: boolean) => {
    void autoLearnSave.run(
      async () => {
        const result = await updateSettings({ autoLearnEnabled: nextAutoLearn });
        if (!result.ok) {
          throw new Error(formatVoiceDictationDictionaryApiError(result.error, intl, limits));
        }
      },
      (err) => (err instanceof Error && err.message
        ? err.message
        : formatMessage({ id: "settings.voiceDictation.dictionary.saveFailed" })),
    );
  }, [autoLearnSave, formatMessage, intl, limits, updateSettings]);

  const handleDraftChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setDraftTerm(event.target.value);
    if (addError) setAddError(null);
  }, [addError]);

  const handleAddSubmit = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (adding || !flagEnabled) return;
    setActionError(null);

    const validated = validateVoiceDictationDictionaryTerm(draftTerm);
    if (!validated.ok) {
      setAddError(formatVoiceDictationDictionaryInvalidTermReason(validated.reason, intl, limits));
      return;
    }

    const alreadyExists = entries.some(
      (entry) => normalizeVoiceDictationDictionaryKey(entry.term) === validated.normalizedTerm,
    );
    if (!alreadyExists && entries.length >= limits.maxEntries) {
      setAddError(formatMessage(
        { id: "settings.voiceDictation.dictionary.error.full" },
        { limit: limits.maxEntries },
      ));
      return;
    }

    setAdding(true);
    setAddError(null);
    const result = await addTerm(validated.term, "manual");
    setAdding(false);

    if (!result.ok) {
      setAddError(formatVoiceDictationDictionaryApiError(result.error, intl, limits));
      return;
    }
    setDraftTerm("");
  }, [addTerm, adding, draftTerm, entries, flagEnabled, formatMessage, intl, limits]);

  const handleRemoveEntry = useCallback(async (entryId: string) => {
    setActionError(null);
    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.add(entryId);
      return next;
    });
    const result = await deleteEntry(entryId);
    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.delete(entryId);
      return next;
    });
    if (!result.ok) {
      setActionError(formatMessage({ id: "settings.voiceDictation.dictionary.deleteFailed" }));
      return;
    }
    setAddError(null);
  }, [deleteEntry, formatMessage]);

  const handleRemoveButtonClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const entryId = event.currentTarget.dataset.entryId;
    if (!entryId) return;
    void handleRemoveEntry(entryId);
  }, [handleRemoveEntry]);

  const handleOpenClearDialog = useCallback(() => {
    setActionError(null);
    setClearDialogOpen(true);
  }, []);

  const handleCloseClearDialog = useCallback(() => {
    setClearDialogOpen(false);
  }, []);

  const handleConfirmClear = useCallback(async () => {
    const result = await clearAll();
    if (!result.ok) {
      throw new Error(formatMessage({ id: "settings.voiceDictation.dictionary.deleteFailed" }));
    }
    setAddError(null);
    setActionError(null);
  }, [clearAll, formatMessage]);

  // Flag-off privacy fallback: stay completely hidden when there are no saved terms.
  if (!flagEnabled && entries.length === 0) {
    return null;
  }

  const loadingInitial = flagEnabled
    && (status === "loading" || (status === "idle" && !skipAutoLoad && Boolean(userId)))
    && entries.length === 0;
  const loadFailed = flagEnabled && status === "error" && entries.length === 0;

  return (
    <div id="voice-dictation-personal-dictionary" data-testid="voice-dictation-dictionary-section">
      <SectionHeader
        className="mb-2"
        label={formatMessage({ id: "settings.voiceDictation.dictionary.sectionLabel" })}
      />
      <Text.Sans
        size="small"
        variant="note"
        className="mb-3"
        data-testid="voice-dictation-dictionary-description"
      >
        {formatMessage({
          id: flagEnabled
            ? "settings.voiceDictation.dictionary.description"
            : "settings.voiceDictation.dictionary.disabledDescription",
        })}
      </Text.Sans>

      <ListRowGroup className="@container" data-testid="voice-dictation-dictionary-card">
        {flagEnabled ? (
          <>
            <ListRow variant="plain" interactive={false}>
              <ListRowBody>
                <ListRowTitle id="voice-dictation-dictionary-enabled-label">
                  {formatMessage({ id: "settings.voiceDictation.dictionary.enabledTitle" })}
                </ListRowTitle>
                <ImmediateSaveStatus
                  id="voice-dictation-dictionary-enabled-status"
                  feedback={enabledSave.feedback}
                  testId="voice-dictation-dictionary-enabled-status"
                />
              </ListRowBody>
              <Switch
                checked={settings.enabled}
                disabled={loadingInitial || enabledSave.saving}
                onCheckedChange={handleToggleEnabled}
                aria-labelledby="voice-dictation-dictionary-enabled-label"
                aria-describedby="voice-dictation-dictionary-enabled-status"
                data-testid="voice-dictation-dictionary-enabled-switch"
              />
            </ListRow>

            <ListRow variant="plain" interactive={false}>
              <ListRowBody>
                <ListRowTitle id="voice-dictation-dictionary-autolearn-label">
                  {formatMessage({ id: "settings.voiceDictation.dictionary.autoLearnTitle" })}
                </ListRowTitle>
                <ListRowDescription id="voice-dictation-dictionary-autolearn-description" wrap>
                  {formatMessage({ id: "settings.voiceDictation.dictionary.autoLearnDescription" })}
                </ListRowDescription>
                <ImmediateSaveStatus
                  id="voice-dictation-dictionary-autolearn-status"
                  feedback={autoLearnSave.feedback}
                  testId="voice-dictation-dictionary-autolearn-status"
                />
              </ListRowBody>
              <Switch
                checked={settings.autoLearnEnabled}
                disabled={loadingInitial || autoLearnSave.saving}
                onCheckedChange={handleToggleAutoLearn}
                aria-labelledby="voice-dictation-dictionary-autolearn-label"
                aria-describedby="voice-dictation-dictionary-autolearn-description voice-dictation-dictionary-autolearn-status"
                data-testid="voice-dictation-dictionary-autolearn-switch"
              />
            </ListRow>
          </>
        ) : null}

        <ListRow variant="plain" interactive={false}>
          <ListRowBody render={<div />} className="min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ListRowTitle id="voice-dictation-dictionary-terms-label">
                  {formatMessage({ id: "settings.voiceDictation.dictionary.termsTitle" })}
                </ListRowTitle>
                <Text.Sans
                  size="small"
                  variant="note"
                  className="shrink-0 tabular-nums"
                  data-testid="voice-dictation-dictionary-count"
                >
                  {formatMessage(
                    { id: "settings.voiceDictation.dictionary.count" },
                    { count: entries.length, limit: limits.maxEntries },
                  )}
                </Text.Sans>
              </div>
              {entries.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleOpenClearDialog}
                  data-testid="voice-dictation-dictionary-clear-button"
                >
                  {formatMessage({ id: "settings.voiceDictation.dictionary.clearAction" })}
                </Button>
              ) : null}
            </div>

            {flagEnabled ? (
              <form onSubmit={handleAddSubmit} className="mt-3" noValidate>
                <div className="flex items-center gap-2">
                  <Input
                    value={draftTerm}
                    onChange={handleDraftChange}
                    placeholder={formatMessage({ id: "settings.voiceDictation.dictionary.inputPlaceholder" })}
                    aria-label={formatMessage({ id: "settings.voiceDictation.dictionary.inputLabel" })}
                    aria-invalid={addError ? true : undefined}
                    aria-describedby={addError ? "voice-dictation-dictionary-add-error" : undefined}
                    disabled={adding}
                    className="min-w-0 flex-1"
                    data-testid="voice-dictation-dictionary-input"
                  />
                  <Button
                    type="submit"
                    variant="outline"
                    size="md"
                    disabled={adding || draftTerm.trim().length === 0}
                    aria-busy={adding || undefined}
                    data-testid="voice-dictation-dictionary-add-button"
                  >
                    {adding ? <Spinner size="xs" role="presentation" aria-hidden="true" /> : null}
                    {formatMessage({ id: "settings.voiceDictation.dictionary.addAction" })}
                  </Button>
                </div>
                {addError ? (
                  <Text.Sans
                    id="voice-dictation-dictionary-add-error"
                    size="small"
                    variant="danger"
                    role="alert"
                    className="mt-1.5"
                    data-testid="voice-dictation-dictionary-add-error"
                  >
                    {addError}
                  </Text.Sans>
                ) : null}
              </form>
            ) : null}

            {actionError ? (
              <Text.Sans
                size="small"
                variant="danger"
                role="alert"
                className="mt-2"
                data-testid="voice-dictation-dictionary-action-error"
              >
                {actionError}
              </Text.Sans>
            ) : null}

            {loadingInitial ? (
              <div
                className="mt-3 flex flex-wrap gap-2"
                aria-busy="true"
                data-testid="voice-dictation-dictionary-loading"
              >
                <Skeleton className="h-7 w-20 rounded-full" />
                <Skeleton className="h-7 w-24 rounded-full" />
                <Skeleton className="h-7 w-16 rounded-full" />
              </div>
            ) : entries.length === 0 ? (
              <Text.Sans
                size="small"
                variant="note"
                className="mt-3"
                data-testid="voice-dictation-dictionary-empty"
              >
                {formatMessage({ id: "settings.voiceDictation.dictionary.empty" })}
              </Text.Sans>
            ) : (
              <ScrollArea
                trigger="none"
                className="mt-3 max-h-[216px] rounded-container border border-line-hairline bg-layer-canvas"
                contentClassName="p-2.5"
                data-testid="voice-dictation-dictionary-scroll-area"
              >
                <ul
                  className="flex flex-wrap gap-1.5"
                  aria-labelledby="voice-dictation-dictionary-terms-label"
                  data-testid="voice-dictation-dictionary-list"
                >
                  {entries.map((entry) => (
                    <li
                      key={entry.id}
                      className="inline-flex h-6 max-w-full items-center gap-1 rounded-full border border-line-hairline bg-layer-card py-0.5 pl-2.5 pr-1 text-xs leading-none text-foreground"
                      data-testid="voice-dictation-dictionary-chip"
                    >
                      <span className="truncate">{entry.term}</span>
                      <button
                        type="button"
                        disabled={deletingIds.has(entry.id)}
                        data-entry-id={entry.id}
                        onClick={handleRemoveButtonClick}
                        aria-label={formatMessage(
                          { id: "settings.voiceDictation.dictionary.removeTerm" },
                          { term: entry.term },
                        )}
                        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-foreground outline-none hover:bg-fill-muted focus-visible:shadow-focus disabled:pointer-events-none disabled:opacity-50"
                        data-testid={`voice-dictation-dictionary-remove-${entry.id}`}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              </ScrollArea>
            )}
          </ListRowBody>
        </ListRow>
      </ListRowGroup>

      {loadFailed ? (
        <Banner
          intent="warning"
          density="sm"
          withIcon
          className="mt-3"
          data-testid="voice-dictation-dictionary-load-error"
          actions={(
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={handleRetryLoad}
              data-testid="voice-dictation-dictionary-retry-button"
            >
              {formatMessage({ id: "settings.voiceDictation.dictionary.retryAction" })}
            </Button>
          )}
        >
          {helperText(
            formatMessage({ id: "settings.voiceDictation.dictionary.loadFailed" }),
            { why: "recovery", about: "dictation" },
          )}
        </Banner>
      ) : null}

      {clearDialogOpen ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.voiceDictation.dictionary.clearDialog.title" })}
          message={formatMessage(
            { id: "settings.voiceDictation.dictionary.clearDialog.body" },
            { count: entries.length },
          )}
          cancelLabel={formatMessage({ id: "settings.voiceDictation.dictionary.clearDialog.cancel" })}
          confirmLabel={formatMessage({ id: "settings.voiceDictation.dictionary.clearDialog.confirm" })}
          confirmVariant="danger"
          initialFocus="cancel"
          confirmTestId="voice-dictation-dictionary-clear-confirm"
          onConfirm={handleConfirmClear}
          onClose={handleCloseClearDialog}
        />
      ) : null}
    </div>
  );
}
