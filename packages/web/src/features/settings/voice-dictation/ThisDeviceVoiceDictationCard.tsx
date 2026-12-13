// Settings › Voice dictation › This device (#wg-live:#48 Part A):
// local-only preferred microphone selector with pre-permission restraint
// (enumerateDevices only on mount, never auto-getUserMedia) and unplugged-mic
// preservation. Structured as a ListRowGroup inside the "This device" section
// so the future Desktop system-audio mute row plugs in below without refactor.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  ListRow,
  ListRowBody,
  ListRowDescription,
  ListRowGroup,
  ListRowTitle,
  Select,
  SelectContent,
  SelectIcon,
  SelectList,
  SelectTrigger,
  SelectValue,
  Spinner,
  helperText,
} from "@botiverse/raft-ui";
import Banner from "../../../components/ui/Banner";
import SectionHeader from "../../../components/ui/SectionHeader";
import {
  VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY,
  enumerateVoiceDictationMicrophones,
  isVoiceDictationMicProbeSupported,
  readPreferredVoiceDictationMic,
  requestVoiceDictationMicrophoneAccess,
  resolvePreferredVoiceDictationMic,
  writePreferredVoiceDictationMic,
} from "../../composer/voiceDictationMicPreferences";
import type {
  MediaDevicesLike,
  StoredVoiceDictationMicPreference,
  VoiceDictationMicDevice,
  VoiceDictationMicProbeErrorCode,
} from "../../composer/voiceDictationMicPreferences";
import { voiceDictationErrorMessage } from "../../composer/voiceDictationPresentation";
import { getSelectMenuOptions } from "../shared/selectOptions";
import type { SelectOption } from "../shared/selectOptions";
import { renderSelectItems } from "../shared/renderSelectItems";

const SYSTEM_DEFAULT_VALUE = "__system_default__";
const UNAVAILABLE_MIC_VALUE = "__unavailable_mic__";

export interface ThisDeviceVoiceDictationCardProps {
  /** Optional DI seam for tests and visual-testing cases. */
  mediaDevices?: MediaDevicesLike | null;
  /** Optional DI seam for tests and visual-testing cases. */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
}

export function ThisDeviceVoiceDictationCard({
  mediaDevices,
  storage,
}: ThisDeviceVoiceDictationCardProps = {}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const resolvedMediaDevices = mediaDevices === undefined
    ? (typeof navigator !== "undefined" ? (navigator.mediaDevices as MediaDevicesLike | undefined) ?? null : null)
    : mediaDevices;
  const probeSupported = isVoiceDictationMicProbeSupported(resolvedMediaDevices);

  const [savedPreference, setSavedPreference] = useState<StoredVoiceDictationMicPreference | null>(
    () => readPreferredVoiceDictationMic(storage),
  );
  const [hasPermission, setHasPermission] = useState(false);
  const [devices, setDevices] = useState<readonly VoiceDictationMicDevice[]>([]);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<VoiceDictationMicProbeErrorCode | "no_labels" | null>(null);

  const refreshDevices = useCallback(async () => {
    const result = await enumerateVoiceDictationMicrophones(resolvedMediaDevices);
    setHasPermission(result.hasPermission);
    setDevices(result.devices);
    if (result.hasPermission) {
      setProbeError(null);
      const currentSaved = readPreferredVoiceDictationMic(storage);
      setSavedPreference(currentSaved);
      resolvePreferredVoiceDictationMic(currentSaved, result.devices, (migrated) => {
        writePreferredVoiceDictationMic(migrated, storage);
        setSavedPreference(migrated);
      });
    }
  }, [resolvedMediaDevices, storage]);

  // Pre-permission restraint: on mount, call ONLY enumerateDevices() — never auto-call getUserMedia().
  useEffect(() => {
    let active = true;
    const run = async () => {
      const result = await enumerateVoiceDictationMicrophones(resolvedMediaDevices);
      if (!active) return;
      setHasPermission(result.hasPermission);
      setDevices(result.devices);
      if (result.hasPermission) {
        const currentSaved = readPreferredVoiceDictationMic(storage);
        setSavedPreference(currentSaved);
        resolvePreferredVoiceDictationMic(currentSaved, result.devices, (migrated) => {
          writePreferredVoiceDictationMic(migrated, storage);
          if (active) setSavedPreference(migrated);
        });
      }
    };
    void run();

    const handleDeviceChange = () => {
      if (active) void refreshDevices();
    };
    resolvedMediaDevices?.addEventListener?.("devicechange", handleDeviceChange);

    const handleStorage = (event: StorageEvent) => {
      if (!active) return;
      if (event.key === null || event.key === VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY) {
        setSavedPreference(readPreferredVoiceDictationMic(storage));
      }
    };
    if (typeof window !== "undefined" && storage === undefined) {
      window.addEventListener("storage", handleStorage);
    }

    return () => {
      active = false;
      resolvedMediaDevices?.removeEventListener?.("devicechange", handleDeviceChange);
      if (typeof window !== "undefined" && storage === undefined) {
        window.removeEventListener("storage", handleStorage);
      }
    };
  }, [refreshDevices, resolvedMediaDevices, storage]);

  const resolution = useMemo(
    () => (hasPermission
      ? resolvePreferredVoiceDictationMic(savedPreference, devices)
      : { status: "system_default" as const, deviceId: null }),
    [devices, hasPermission, savedPreference],
  );

  const handleCheckMicrophones = useCallback(async () => {
    if (probing) return;
    setProbing(true);
    setProbeError(null);
    const result = await requestVoiceDictationMicrophoneAccess(resolvedMediaDevices);
    setProbing(false);
    if (!result.ok) {
      setProbeError(result.error);
      return;
    }
    setHasPermission(result.hasPermission);
    setDevices(result.devices);
    if (!result.hasPermission) {
      setProbeError("no_labels");
      return;
    }
    const currentSaved = readPreferredVoiceDictationMic(storage);
    setSavedPreference(currentSaved);
    resolvePreferredVoiceDictationMic(currentSaved, result.devices, (migrated) => {
      writePreferredVoiceDictationMic(migrated, storage);
      setSavedPreference(migrated);
    });
  }, [probing, resolvedMediaDevices, storage]);

  const handleUseSystemDefault = useCallback(() => {
    writePreferredVoiceDictationMic(null, storage);
    setSavedPreference(null);
  }, [storage]);

  const handleSelectDevice = useCallback((nextValue: string | null) => {
    if (nextValue == null || nextValue === UNAVAILABLE_MIC_VALUE) return;
    if (nextValue === SYSTEM_DEFAULT_VALUE) {
      handleUseSystemDefault();
      return;
    }
    const chosen = devices.find((device) => device.deviceId === nextValue);
    if (!chosen) return;
    const pref: StoredVoiceDictationMicPreference = {
      deviceId: chosen.deviceId,
      ...(chosen.groupId ? { groupId: chosen.groupId } : {}),
      label: chosen.label,
    };
    writePreferredVoiceDictationMic(pref, storage);
    setSavedPreference(pref);
  }, [devices, handleUseSystemDefault, storage]);

  const unavailablePreference = resolution.status === "unavailable" ? resolution.missingPreference : null;

  const allSelectItems = useMemo<SelectOption[]>(() => {
    const items: SelectOption[] = [
      { value: SYSTEM_DEFAULT_VALUE, label: formatMessage({ id: "settings.voiceDictation.mic.systemDefault" }) },
      ...devices.map((device) => ({ value: device.deviceId, label: device.label })),
    ];
    if (unavailablePreference) {
      items.push({
        value: UNAVAILABLE_MIC_VALUE,
        label: formatMessage(
          { id: "settings.voiceDictation.mic.unavailableOption" },
          { label: unavailablePreference.label },
        ),
        disabled: true,
      });
    }
    return items;
  }, [devices, formatMessage, unavailablePreference]);

  const menuOptions = useMemo(
    () => getSelectMenuOptions(allSelectItems, "", { hiddenOptionValues: [UNAVAILABLE_MIC_VALUE] }),
    [allSelectItems],
  );

  const selectedValue = resolution.status === "matched"
    ? resolution.deviceId
    : unavailablePreference
      ? UNAVAILABLE_MIC_VALUE
      : SYSTEM_DEFAULT_VALUE;

  const probeErrorMessage = useMemo(() => {
    if (!probeError) return null;
    if (probeError === "no_labels") {
      return formatMessage({ id: "settings.voiceDictation.mic.probeNoLabels" });
    }
    if (probeError === "permission_denied") {
      return voiceDictationErrorMessage({ code: "mic_permission" }, intl);
    }
    if (probeError === "not_found") {
      return voiceDictationErrorMessage({ code: "mic_none" }, intl);
    }
    if (probeError === "busy") {
      return voiceDictationErrorMessage({ code: "mic_busy" }, intl);
    }
    if (probeError === "unsupported") {
      return formatMessage({ id: "settings.voiceDictation.mic.unsupportedHint" });
    }
    return formatMessage({ id: "settings.voiceDictation.mic.probeError.failed" });
  }, [formatMessage, intl, probeError]);

  return (
    <div>
      <SectionHeader
        className="mb-3"
        label={formatMessage({ id: "settings.voiceDictation.device.sectionLabel" })}
      />

      <ListRowGroup className="@container" data-testid="voice-dictation-device-card">
        <ListRow id="voice-dictation-microphone" variant="plain" interactive={false} className="@max-lg:flex-wrap">
          {hasPermission ? (
            <>
              <ListRowBody>
                <ListRowTitle id="voice-dictation-mic-label">
                  {formatMessage({ id: "settings.voiceDictation.mic.title" })}
                </ListRowTitle>
              </ListRowBody>
              <div className="shrink-0 @max-lg:basis-full">
                <Select
                  value={selectedValue}
                  onValueChange={handleSelectDevice}
                  items={allSelectItems}
                >
                  <SelectTrigger
                    fit
                    className="@max-lg:w-full @max-lg:max-w-sm"
                    aria-labelledby="voice-dictation-mic-label"
                    data-testid="voice-dictation-mic-select"
                  >
                    <SelectValue />
                    <SelectIcon />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectList>
                      {renderSelectItems(menuOptions)}
                    </SelectList>
                  </SelectContent>
                </Select>
              </div>
            </>
          ) : (
            <>
              <ListRowBody>
                <ListRowTitle id="voice-dictation-mic-label">
                  {formatMessage({ id: "settings.voiceDictation.mic.title" })}
                </ListRowTitle>
                <ListRowDescription wrap data-testid="voice-dictation-mic-pregrant-hint">
                  {formatMessage({
                    id: probeSupported
                      ? "settings.voiceDictation.mic.preGrantHint"
                      : "settings.voiceDictation.mic.unsupportedHint",
                  })}
                </ListRowDescription>
              </ListRowBody>
              <div className="shrink-0 @max-lg:basis-full">
                <Button
                  type="button"
                  variant="outline"
                  size="md"
                  disabled={probing || !probeSupported}
                  aria-busy={probing || undefined}
                  onClick={handleCheckMicrophones}
                  data-testid="voice-dictation-check-mics-button"
                >
                  {probing ? <Spinner size="xs" role="presentation" aria-hidden="true" /> : null}
                  {formatMessage({
                    id: probing
                      ? "settings.voiceDictation.mic.checking"
                      : "settings.voiceDictation.mic.checkAction",
                  })}
                </Button>
              </div>
            </>
          )}
        </ListRow>
      </ListRowGroup>

      {probeErrorMessage ? (
        <Banner
          intent="warning"
          density="sm"
          withIcon
          className="mt-3"
          data-testid="voice-dictation-mic-probe-error"
        >
          {helperText(probeErrorMessage, { why: "recovery", about: "dictation" })}
        </Banner>
      ) : null}

      {unavailablePreference ? (
        <Banner
          intent="info"
          density="sm"
          withIcon
          live={false}
          className="mt-3"
          data-testid="voice-dictation-mic-unavailable-hint"
          actions={(
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={handleUseSystemDefault}
              data-testid="voice-dictation-use-system-default-button"
            >
              {formatMessage({ id: "settings.voiceDictation.mic.useSystemDefault" })}
            </Button>
          )}
        >
          {helperText(
            formatMessage(
              { id: "settings.voiceDictation.mic.unavailableHint" },
              { label: unavailablePreference.label },
            ),
            { why: "consequence", about: "dictation" },
          )}
        </Banner>
      ) : null}
    </div>
  );
}
