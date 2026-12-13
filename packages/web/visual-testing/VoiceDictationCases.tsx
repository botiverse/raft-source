import { useCallback, useMemo, useRef } from "react";
import { useIntl } from "react-intl";
import { ImagePlus, Paperclip, Send } from "lucide-react";
import {
  Composer,
  ComposerActions,
  ComposerIconButton,
  ComposerInput,
  ComposerSubmit,
  ComposerToolbar,
} from "@botiverse/raft-ui";
import { ComposerExpandButton } from "../src/features/composer/ComposerExpandButton";
import { ComposerVoiceDictationComposingOverlay } from "../src/features/composer/ComposerVoiceDictationComposingOverlay";
import { ComposerVoiceDictationControls } from "../src/features/composer/ComposerVoiceDictationControls";
import { ComposerVoiceDictationNotice } from "../src/features/composer/ComposerVoiceDictationNotice";
import type { VoiceDictationPhase } from "../src/features/composer/voiceDictationController";
import type { VoiceDictationGestureMode } from "../src/features/composer/voiceDictationGesture";
import type { DictationRange } from "../src/features/composer/voiceDictationText";
import type {
  VoiceDictationError,
  VoiceDictationFallbackNotice,
  VoiceDictationQuota,
} from "../src/features/composer/voiceDictationTransport";
import { ShortcutHelpList } from "../src/features/keyboard-shortcuts/ShortcutHelpList";
import { setServerFeatureFlagForTests, VOICE_DICTATION_FEATURE_FLAG_KEY } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";

// Composer voice dictation (#raft-feature-flag:#24, Kirby spec msg=da8249f9 + msg=a89a758c):
// every visual state of the single Mic button, active Raft-yellow circle + halo,
// hold-to-talk popover with live dot + clock, and low-quota / error banners.

export const VOICE_DICTATION_CASE_ID = "components.composer.voice-dictation.states";
export const VOICE_DICTATION_SHORTCUT_CASE_ID = "components.composer.voice-dictation.shortcut-settings";

interface DictationFixture {
  id: string;
  label: string;
  draft: string;
  provisionalRange?: DictationRange | null;
  phase: VoiceDictationPhase;
  gestureMode: VoiceDictationGestureMode;
  audioLevel: number;
  elapsedMs: number;
  error?: VoiceDictationError | null;
  lowQuota?: VoiceDictationQuota | null;
  fallbackNotice?: VoiceDictationFallbackNotice | null;
  narrow?: boolean;
}

function nextLocalTomorrowUtcMidnightIso(): string {
  const now = new Date();
  const nextUtcMidnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  // If next UTC midnight still falls on the viewer's current local calendar day (e.g. 00:00–07:59 CST),
  // step one day forward so the visual fixture consistently shows the "tomorrow" reset copy.
  if (
    nextUtcMidnight.getFullYear() === now.getFullYear()
    && nextUtcMidnight.getMonth() === now.getMonth()
    && nextUtcMidnight.getDate() === now.getDate()
  ) {
    nextUtcMidnight.setUTCDate(nextUtcMidnight.getUTCDate() + 1);
  }
  return nextUtcMidnight.toISOString();
}

const NEXT_UTC_MIDNIGHT_ISO = nextLocalTomorrowUtcMidnightIso();

const FIXTURES: readonly DictationFixture[] = [
  {
    id: "idle",
    label: "1. Idle (desktop composer toolbar)",
    draft: "",
    phase: "idle",
    gestureMode: "idle",
    audioLevel: 0,
    elapsedMs: 0,
  },
  {
    id: "starting",
    label: "2. Starting — clicked, waiting for mic (neutral thin spinner ring, no yellow disc/halo)",
    draft: "",
    phase: "starting",
    gestureMode: "pending_hold",
    audioLevel: 0,
    elapsedMs: 0,
  },
  {
    id: "listening-locked",
    label: "3. Listening — short tap continuous mode, normal speech (halo expanding with RMS)",
    draft: "Can we deploy the joint channel fix to staging before",
    provisionalRange: { start: 39, end: 53 },
    phase: "listening",
    gestureMode: "locked",
    audioLevel: 0.5,
    elapsedMs: 0,
  },
  {
    id: "finishing",
    label: "4. Finishing — stopped, awaiting final text (neutral thin spinner ring + synced dotted underline)",
    draft: "Can we deploy the joint channel fix to staging before lunch",
    provisionalRange: { start: 39, end: 59 },
    phase: "finishing",
    gestureMode: "idle",
    audioLevel: 0,
    elapsedMs: 0,
  },
  {
    id: "listening-peak",
    label: "5. Listening — peak speech volume (+6 px outward halo, 0.60 opacity)",
    draft: "Sounds good, I will review the Artifact right after standup.",
    phase: "listening",
    gestureMode: "locked",
    audioLevel: 1,
    elapsedMs: 0,
  },
  {
    id: "listening-holding",
    label: "6. Listening — press-and-hold push-to-talk (yellow circle + dot & clock popover)",
    draft: "Sounds good, I will review the Artifact right after standup",
    phase: "listening",
    gestureMode: "holding",
    audioLevel: 0.65,
    elapsedMs: 4200,
  },
  {
    id: "low-quota",
    label: "6. Low daily quota notice (~5 min left)",
    draft: "Drafting a quick summary for #proj-frontend",
    phase: "listening",
    gestureMode: "locked",
    audioLevel: 0.3,
    elapsedMs: 0,
    lowQuota: {
      used: 6900,
      limit: 7200,
      remaining: 300,
      resetsAt: NEXT_UTC_MIDNIGHT_ISO,
      unit: "seconds",
    },
  },
  {
    id: "error-mic-permission",
    label: "7. Error — microphone permission blocked",
    draft: "",
    phase: "error",
    gestureMode: "idle",
    audioLevel: 0,
    elapsedMs: 0,
    error: { code: "mic_permission" },
  },
  {
    id: "error-session-limit-reached",
    label: "8. Info — single session length limit reached (spoken text kept)",
    draft: "We finished rolling out the streaming bridge and verified both staging nodes before opening the rollout thread.",
    phase: "error",
    gestureMode: "idle",
    audioLevel: 0,
    elapsedMs: 0,
    error: { code: "session_limit_reached" },
  },
  {
    id: "error-quota-exceeded",
    label: "9. Warning — daily quota exhausted (mic disabled)",
    draft: "",
    phase: "error",
    gestureMode: "idle",
    audioLevel: 0,
    elapsedMs: 0,
    error: {
      code: "quota_exceeded",
      quota: { used: 7200, limit: 7200, resetsAt: NEXT_UTC_MIDNIGHT_ISO, unit: "seconds" },
    },
  },
  {
    id: "error-busy",
    label: "10. Warning — dictation service busy (mic stays clickable)",
    draft: "",
    phase: "error",
    gestureMode: "idle",
    audioLevel: 0,
    elapsedMs: 0,
    error: { code: "busy" },
  },
  {
    id: "error-unavailable",
    label: "11. Warning — dictation temporarily unavailable (mic stays clickable)",
    draft: "",
    phase: "error",
    gestureMode: "idle",
    audioLevel: 0,
    elapsedMs: 0,
    error: { code: "unavailable" },
  },
  {
    id: "narrow-thread-listening",
    label: "12. Narrow thread panel (380px) while listening",
    draft: "Checking the thread layout width with active dictation",
    phase: "listening",
    gestureMode: "locked",
    audioLevel: 0.5,
    elapsedMs: 0,
    narrow: true,
  },
  {
    id: "fallback-slow-transcribing",
    label: "13. Weak-network State A — auto HTTP fallback still transcribing (> 1.5 s)",
    draft: "",
    phase: "idle",
    gestureMode: "idle",
    audioLevel: 0,
    elapsedMs: 0,
    fallbackNotice: {
      status: "uploading_slow",
      bufferedMs: 12_000,
      expiresAtMs: Date.now() + 180_000,
    },
  },
  {
    id: "fallback-retry-failed",
    label: "14. Weak-network State B — HTTP fallback failed, manual retry available (12 s)",
    draft: "",
    phase: "idle",
    gestureMode: "idle",
    audioLevel: 0,
    elapsedMs: 0,
    fallbackNotice: {
      status: "retry_available",
      bufferedMs: 12_000,
      expiresAtMs: Date.now() + 180_000,
      retrying: false,
    },
  },
];

const noop = () => undefined;

function DictationFixtureCard({ item, placeholder }: { item: DictationFixture; placeholder: string }) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const getTextarea = useCallback(() => textareaRef.current, []);

  return (
    <section
      data-dictation-fixture={item.id}
      className={`${item.narrow ? "w-[380px]" : "w-full"} flex flex-col gap-2 ${item.gestureMode === "holding" ? "pb-1 pt-2" : ""}`}
    >
      <div className={item.gestureMode === "holding" ? "mb-9 text-caption font-semibold text-foreground" : "text-caption font-semibold text-foreground"}>{item.label}</div>
      <div data-dictation-stack={item.id} className="flex flex-col gap-2 bg-layer-canvas p-3">
        <ComposerVoiceDictationNotice
          error={item.error ?? null}
          lowQuota={item.lowQuota ?? null}
          fallbackNotice={item.fallbackNotice ?? null}
          onDismissError={noop}
          onDismissLowQuota={noop}
          onRetryFallback={noop}
          onDiscardFallback={noop}
        />
        <Composer>
          <div className="relative">
            <ComposerInput
              ref={textareaRef}
              readOnly
              value={item.draft}
              placeholder={placeholder}
              rows={1}
            />
            {item.provisionalRange ? (
              <ComposerVoiceDictationComposingOverlay
                getTextarea={getTextarea}
                provisionalRange={item.provisionalRange}
                textValue={item.draft}
              />
            ) : null}
          </div>
          <ComposerToolbar>
            <ComposerActions>
              <ComposerIconButton aria-label="Attach media">
                <ImagePlus size={18} />
              </ComposerIconButton>
              <ComposerIconButton aria-label="Attach file">
                <Paperclip size={18} />
              </ComposerIconButton>
            </ComposerActions>
            <div className="flex items-center gap-2">
              {!item.narrow ? <ComposerExpandButton onExpand={noop} /> : null}
              <ComposerVoiceDictationControls
                phase={item.phase}
                gestureMode={item.gestureMode}
                audioLevel={item.audioLevel}
                elapsedMs={item.elapsedMs}
                quotaExhausted={item.error?.code === "quota_exceeded"}
                quotaResetsAt={item.error?.code === "quota_exceeded" ? item.error.quota?.resetsAt : undefined}
                onPointerDown={noop}
                onPointerUp={noop}
                onPointerCancel={noop}
                onClick={noop}
              />
              <ComposerSubmit
                size="icon-md"
                disabled={item.draft.length === 0}
                focusableWhenDisabled
                aria-label="Send"
              >
                <Send size={18} />
              </ComposerSubmit>
            </div>
          </ComposerToolbar>
        </Composer>
      </div>
    </section>
  );
}

export function VoiceDictationCase() {
  const intl = useIntl();
  const placeholder = intl.formatMessage({ id: "message.composer.messagePlaceholder" }, { channel: "#general" });
  return (
    <main className="min-h-screen bg-layer-canvas p-6 font-sans text-foreground">
      <div
        data-visual-case={VOICE_DICTATION_CASE_ID}
        className="flex w-[680px] flex-col gap-5 p-4"
      >
        {FIXTURES.map((item) => (
          <DictationFixtureCard key={item.id} item={item} placeholder={placeholder} />
        ))}
      </div>
    </main>
  );
}

const VISUAL_SERVER_ID = "00000000-0000-4000-8000-000000000708";

export function VoiceDictationShortcutSettingsCase() {
  useMemo(() => {
    useServerStore.setState({
      current: {
        id: VISUAL_SERVER_ID,
        name: "Raft",
        slug: "raft",
        role: "member",
      } as ReturnType<typeof useServerStore.getState>["current"],
    });
    setServerFeatureFlagForTests(VISUAL_SERVER_ID, VOICE_DICTATION_FEATURE_FLAG_KEY, true);
  }, []);

  return (
    <main className="min-h-screen bg-layer-canvas p-6 font-sans text-foreground">
      <div
        data-visual-case={VOICE_DICTATION_SHORTCUT_CASE_ID}
        className="w-[460px] rounded-surface border border-line-hairline bg-layer-panel p-5"
      >
        <ShortcutHelpList editable />
      </div>
    </main>
  );
}
