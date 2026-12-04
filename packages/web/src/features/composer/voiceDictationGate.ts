// Feature flag and role gating for composer voice dictation (#raft-feature-flag:#24).
// - Requires server feature flag `voice_dictation_v1` enabled (default off).
// - Excludes server guests (server returns 404 `voice_dictation_disabled` for guests).
// - Keeps browser audio capability detection separate from policy gating so
//   missing mic APIs are distinguishable from a disabled feature.
import type { ServerRole } from "@botiverse/raft-shared";
import { useServerFeatureFlag, VOICE_DICTATION_FEATURE_FLAG_KEY } from "../../store/serverFeatureFlags";
import { useServerStore } from "../../store/serverStore";

export interface ComposerVoiceDictationGateInput {
  flagEnabled: boolean;
  serverRole: ServerRole | null | undefined;
  /** Compact comment / override composers opt out unless `allowCompact`. */
  variant?: "full" | "compact";
  /** A compact box that takes dictation on purpose (the Artifact comment box); MessageInput's compact ones don't pass it. */
  allowCompact?: boolean;
  disabled?: boolean;
}

/** Pure policy gate: full composer (or a compact one that opts in), flag on, non-guest server member. */
export function canUseComposerVoiceDictation({
  flagEnabled,
  serverRole,
  variant = "full",
  allowCompact = false,
  disabled = false,
}: ComposerVoiceDictationGateInput): boolean {
  if (!flagEnabled || disabled || (variant === "compact" && !allowCompact)) return false;
  if (!serverRole || serverRole === "guest") return false;
  return true;
}

interface AudioCapableWindow {
  navigator?: {
    mediaDevices?: {
      getUserMedia?: unknown;
    };
  };
  AudioContext?: unknown;
  webkitAudioContext?: unknown;
}

/** Whether the current browser/Electron context exposes getUserMedia + Web Audio. */
export function isVoiceDictationCaptureSupported(
  win: AudioCapableWindow | undefined = typeof window !== "undefined" ? (window as unknown as AudioCapableWindow) : undefined,
): boolean {
  if (!win) return false;
  const hasMic = typeof win.navigator?.mediaDevices?.getUserMedia === "function";
  const hasAudioContext = typeof win.AudioContext === "function" || typeof win.webkitAudioContext === "function";
  return hasMic && hasAudioContext;
}

/** React gate hook using narrow Zustand + feature-flag subscriptions. */
export function useComposerVoiceDictationEnabled(options: {
  variant?: "full" | "compact";
  allowCompact?: boolean;
  disabled?: boolean;
} = {}): boolean {
  const flagEnabled = useServerFeatureFlag(VOICE_DICTATION_FEATURE_FLAG_KEY).enabled;
  const serverRole = useServerStore((s) => s.current?.role ?? null);
  return canUseComposerVoiceDictation({
    flagEnabled,
    serverRole,
    variant: options.variant,
    allowCompact: options.allowCompact,
    disabled: options.disabled,
  });
}

/**
 * Whether a box shows the mic: the policy gate, a server open and a browser that can capture audio. What
 * `useComposerVoiceDictation` reports as `enabled`, for a control outside the box that starts it (the
 * Artifact phone talk bar's mic).
 */
export function useVoiceDictationAvailable(options: {
  variant?: "full" | "compact";
  allowCompact?: boolean;
  disabled?: boolean;
  ownerWindow?: Window;
} = {}): boolean {
  const policyEnabled = useComposerVoiceDictationEnabled(options);
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const captureSupported = isVoiceDictationCaptureSupported(
    (options.ownerWindow ?? (typeof window !== "undefined" ? window : undefined)) as unknown as AudioCapableWindow | undefined,
  );
  return policyEnabled && captureSupported && Boolean(serverId);
}
