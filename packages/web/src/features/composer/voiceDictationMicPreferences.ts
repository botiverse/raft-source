// Local-only preferred microphone storage, `deviceId` rotation recovery, and
// permission-restrained enumeration helpers for voice dictation (#wg-live:#48).
// Kept pure TypeScript with zero `@holtjs/live/dictation` imports so both the
// Voice dictation Settings tab and the lazy dictation engine can share it
// without adding runtime SDK weight to cold boot or Settings bundles.

export const VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY = "raft:voice-dictation:preferred-mic:v1";

/** Chromium / WebRTC virtual pseudo-device ids represented by "System default". */
const PSEUDO_DEVICE_IDS: ReadonlySet<string> = new Set(["default", "communications"]);

export interface StoredVoiceDictationMicPreference {
  readonly deviceId: string;
  readonly groupId?: string;
  readonly label: string;
}

export interface VoiceDictationMicDevice {
  readonly deviceId: string;
  readonly groupId: string;
  readonly label: string;
}

export type AudioInputDeviceLike = Pick<MediaDeviceInfo, "kind" | "deviceId" | "groupId" | "label">;

export interface MediaDevicesLike {
  enumerateDevices?: () => Promise<ReadonlyArray<AudioInputDeviceLike>>;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  addEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

export interface VoiceDictationMicEnumerationResult {
  readonly supported: boolean;
  readonly hasPermission: boolean;
  readonly devices: readonly VoiceDictationMicDevice[];
}

export type VoiceDictationMicProbeErrorCode =
  | "permission_denied"
  | "not_found"
  | "busy"
  | "unsupported"
  | "failed";

export type VoiceDictationMicProbeResult =
  | {
      readonly ok: true;
      readonly hasPermission: boolean;
      readonly devices: readonly VoiceDictationMicDevice[];
    }
  | {
      readonly ok: false;
      readonly error: VoiceDictationMicProbeErrorCode;
    };

export type PreferredMicResolution =
  | { readonly status: "system_default"; readonly deviceId: null }
  | {
      readonly status: "matched";
      readonly deviceId: string;
      readonly device: VoiceDictationMicDevice;
      readonly migrated: boolean;
    }
  | {
      readonly status: "unavailable";
      readonly deviceId: null;
      readonly missingPreference: StoredVoiceDictationMicPreference;
    };

export type DictationStartMicTarget =
  | { readonly kind: "system_default" }
  | { readonly kind: "preferred"; readonly deviceId: string }
  | { readonly kind: "fallback_to_default"; readonly missingPreference: StoredVoiceDictationMicPreference };

function getDefaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function getDefaultMediaDevices(): MediaDevicesLike | null {
  try {
    if (typeof navigator === "undefined") return null;
    return (navigator.mediaDevices as MediaDevicesLike | undefined) ?? null;
  } catch {
    return null;
  }
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Whether a candidate preference record is valid and refers to a concrete device. */
export function normalizeStoredMicPreference(raw: unknown): StoredVoiceDictationMicPreference | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const deviceId = normalizeNonEmptyString(candidate.deviceId);
  const label = normalizeNonEmptyString(candidate.label);
  if (!deviceId || !label || PSEUDO_DEVICE_IDS.has(deviceId)) return null;
  const groupId = normalizeNonEmptyString(candidate.groupId);
  return groupId ? { deviceId, groupId, label } : { deviceId, label };
}

/** Read the per-device preferred microphone from localStorage (`null` = system default). */
export function readPreferredVoiceDictationMic(
  storage: Pick<Storage, "getItem"> | null | undefined = getDefaultStorage(),
): StoredVoiceDictationMicPreference | null {
  if (!storage) return null;
  try {
    const serialized = storage.getItem(VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY);
    if (!serialized) return null;
    return normalizeStoredMicPreference(JSON.parse(serialized));
  } catch {
    return null;
  }
}

/** Persist the per-device preferred microphone in localStorage (never synced to server). */
export function writePreferredVoiceDictationMic(
  preference: StoredVoiceDictationMicPreference | null,
  storage: Pick<Storage, "setItem" | "removeItem"> | null | undefined = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    if (preference === null) {
      storage.removeItem(VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY);
      return;
    }
    const normalized = normalizeStoredMicPreference(preference);
    if (!normalized) {
      storage.removeItem(VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY);
      return;
    }
    storage.setItem(VOICE_DICTATION_PREFERRED_MIC_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Best-effort local storage write (ignore private-mode / quota errors).
  }
}

/**
 * Filter, deduplicate, and classify raw `enumerateDevices()` entries into
 * selectable physical `audioinput` devices.
 *
 * `hasLabelledDevices` is true iff at least one `audioinput` entry exposes a
 * non-empty `label` (indicating microphone permission has been granted).
 */
export function normalizeAudioInputDevices(
  rawDevices: ReadonlyArray<AudioInputDeviceLike>,
): { readonly hasLabelledDevices: boolean; readonly devices: readonly VoiceDictationMicDevice[] } {
  let hasLabelledDevices = false;
  const seenDeviceIds = new Set<string>();
  const devices: VoiceDictationMicDevice[] = [];

  for (const entry of rawDevices) {
    if (entry.kind !== "audioinput") continue;
    const label = normalizeNonEmptyString(entry.label);
    if (label) hasLabelledDevices = true;
    const deviceId = normalizeNonEmptyString(entry.deviceId);
    if (!deviceId || !label) continue;
    if (PSEUDO_DEVICE_IDS.has(deviceId)) continue;
    if (seenDeviceIds.has(deviceId)) continue;
    seenDeviceIds.add(deviceId);
    devices.push({
      deviceId,
      groupId: normalizeNonEmptyString(entry.groupId) ?? "",
      label,
    });
  }

  return { hasLabelledDevices, devices };
}

/**
 * Resolve a saved preferred microphone against currently enumerated `audioinput`
 * devices with transparent `deviceId` rotation recovery:
 * 1. Exact `deviceId` match.
 * 2. Unique `groupId` + `label` match (migrates stored `deviceId`).
 * 3. Unique `label` match when `groupId` also changed across restart/replug
 *    (migrates stored `deviceId` + `groupId`).
 * 4. Otherwise returns `"unavailable"` (`deviceId: null`) while leaving the
 *    saved preference intact so reconnecting restores it automatically.
 */
export function resolvePreferredVoiceDictationMic(
  saved: StoredVoiceDictationMicPreference | null,
  availableDevices: readonly VoiceDictationMicDevice[],
  onMigrate?: (next: StoredVoiceDictationMicPreference) => void,
): PreferredMicResolution {
  if (!saved) {
    return { status: "system_default", deviceId: null };
  }

  const byId = availableDevices.find((device) => device.deviceId === saved.deviceId);
  if (byId) {
    const metadataChanged = byId.label !== saved.label || (byId.groupId.length > 0 && byId.groupId !== (saved.groupId ?? ""));
    if (metadataChanged) {
      onMigrate?.({
        deviceId: byId.deviceId,
        ...(byId.groupId ? { groupId: byId.groupId } : {}),
        label: byId.label,
      });
    }
    return { status: "matched", deviceId: byId.deviceId, device: byId, migrated: false };
  }

  if (saved.groupId) {
    const groupLabelMatches = availableDevices.filter(
      (device) => device.groupId === saved.groupId && device.label === saved.label,
    );
    if (groupLabelMatches.length === 1) {
      const matched = groupLabelMatches[0];
      onMigrate?.({
        deviceId: matched.deviceId,
        ...(matched.groupId ? { groupId: matched.groupId } : {}),
        label: matched.label,
      });
      return { status: "matched", deviceId: matched.deviceId, device: matched, migrated: true };
    }
  }

  const labelMatches = availableDevices.filter((device) => device.label === saved.label);
  if (labelMatches.length === 1) {
    const matched = labelMatches[0];
    onMigrate?.({
      deviceId: matched.deviceId,
      ...(matched.groupId ? { groupId: matched.groupId } : {}),
      label: matched.label,
    });
    return { status: "matched", deviceId: matched.deviceId, device: matched, migrated: true };
  }

  return { status: "unavailable", deviceId: null, missingPreference: saved };
}

/**
 * Resolve which microphone target a dictation `start()` should request.
 * Returns synchronously when no preferred microphone is saved (zero latency on
 * the default path); otherwise checks `enumerateDevices()` to recover rotated
 * `deviceId`s or detect unplugged devices without erasing the stored preference.
 */
export function resolvePreferredMicForDictationStartSyncOrAsync(options?: {
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  mediaDevices?: MediaDevicesLike | null;
}): DictationStartMicTarget | Promise<DictationStartMicTarget> {
  const storage = options?.storage === undefined ? getDefaultStorage() : options.storage;
  const saved = readPreferredVoiceDictationMic(storage);
  if (!saved) {
    return { kind: "system_default" };
  }

  const mediaDevices = options?.mediaDevices === undefined ? getDefaultMediaDevices() : options.mediaDevices;
  if (typeof mediaDevices?.enumerateDevices !== "function") {
    return { kind: "preferred", deviceId: saved.deviceId };
  }

  return mediaDevices.enumerateDevices().then(
    (rawDevices): DictationStartMicTarget => {
      const audioInputs = rawDevices.filter((entry) => entry.kind === "audioinput");
      const { hasLabelledDevices, devices } = normalizeAudioInputDevices(rawDevices);
      // Permission not currently exposed via enumerateDevices (empty labels/ids):
      // let getUserMedia({ audio: { deviceId: { exact } } }) verify availability.
      if (audioInputs.length > 0 && !hasLabelledDevices) {
        return { kind: "preferred", deviceId: saved.deviceId };
      }
      const resolution = resolvePreferredVoiceDictationMic(saved, devices, (migrated) => {
        writePreferredVoiceDictationMic(migrated, storage);
      });
      if (resolution.status === "matched") {
        return { kind: "preferred", deviceId: resolution.deviceId };
      }
      if (resolution.status === "unavailable") {
        return { kind: "fallback_to_default", missingPreference: resolution.missingPreference };
      }
      return { kind: "system_default" };
    },
    (): DictationStartMicTarget => ({ kind: "preferred", deviceId: saved.deviceId }),
  );
}

/** Async convenience wrapper around `resolvePreferredMicForDictationStartSyncOrAsync`. */
export async function resolvePreferredMicForDictationStart(options?: {
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  mediaDevices?: MediaDevicesLike | null;
}): Promise<DictationStartMicTarget> {
  return resolvePreferredMicForDictationStartSyncOrAsync(options);
}

/** Whether the current runtime exposes `getUserMedia` + `enumerateDevices` for microphone probing. */
export function isVoiceDictationMicProbeSupported(
  mediaDevices: MediaDevicesLike | null | undefined = getDefaultMediaDevices(),
): boolean {
  return typeof mediaDevices?.enumerateDevices === "function" && typeof mediaDevices?.getUserMedia === "function";
}

/**
 * Permission-restrained enumeration: calls ONLY `enumerateDevices()` and NEVER
 * triggers `getUserMedia()`. Safe to invoke on Settings tab mount and on
 * `devicechange` events.
 */
export async function enumerateVoiceDictationMicrophones(
  mediaDevices: MediaDevicesLike | null | undefined = getDefaultMediaDevices(),
): Promise<VoiceDictationMicEnumerationResult> {
  if (typeof mediaDevices?.enumerateDevices !== "function") {
    return { supported: false, hasPermission: false, devices: [] };
  }
  try {
    const raw = await mediaDevices.enumerateDevices();
    const { hasLabelledDevices, devices } = normalizeAudioInputDevices(raw);
    return {
      supported: typeof mediaDevices.getUserMedia === "function",
      hasPermission: hasLabelledDevices,
      devices,
    };
  } catch {
    return {
      supported: typeof mediaDevices.getUserMedia === "function",
      hasPermission: false,
      devices: [],
    };
  }
}

function classifyMicProbeError(error: unknown): VoiceDictationMicProbeErrorCode {
  const name = typeof error === "object" && error !== null && "name" in error
    ? String((error as { name?: unknown }).name ?? "")
    : "";
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "permission_denied";
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return "not_found";
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "busy";
    case "NotSupportedError":
      return "unsupported";
    default:
      return "failed";
  }
}

/**
 * Manual user-triggered microphone permission probe ("Check microphones"):
 * requests `getUserMedia({ audio: true })`, immediately stops every returned
 * track, and re-enumerates `audioinput` devices.
 */
export async function requestVoiceDictationMicrophoneAccess(
  mediaDevices: MediaDevicesLike | null | undefined = getDefaultMediaDevices(),
): Promise<VoiceDictationMicProbeResult> {
  if (typeof mediaDevices?.getUserMedia !== "function" || typeof mediaDevices?.enumerateDevices !== "function") {
    return { ok: false, error: "unsupported" };
  }
  let stream: MediaStream | null = null;
  try {
    stream = await mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    return { ok: false, error: classifyMicProbeError(error) };
  } finally {
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Best-effort track teardown.
        }
      }
    }
  }

  const enumerated = await enumerateVoiceDictationMicrophones(mediaDevices);
  return {
    ok: true,
    hasPermission: enumerated.hasPermission,
    devices: enumerated.devices,
  };
}
