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
import { ComposerVoiceDictationControls } from "../src/features/composer/ComposerVoiceDictationControls";
import { ComposerVoiceDictationNotice } from "../src/features/composer/ComposerVoiceDictationNotice";
import type { VoiceDictationPhase } from "../src/features/composer/voiceDictationController";
import type { VoiceDictationGestureMode } from "../src/features/composer/voiceDictationGesture";
import type { VoiceDictationError, VoiceDictationQuota } from "../src/features/composer/voiceDictationTransport";

// Composer voice dictation (#raft-feature-flag:#24, Kirby spec msg=da8249f9 + msg=a89a758c):
// every visual state of the single Mic button, active Raft-yellow circle + halo,
// hold-to-talk popover with live dot + clock, and low-quota / error banners.

export const VOICE_DICTATION_CASE_ID = "components.composer.voice-dictation.states";

interface DictationFixture {
  id: string;
  label: string;
  draft: string;
  phase: VoiceDictationPhase;
  gestureMode: VoiceDictationGestureMode;
  audioLevel: number;
  elapsedMs: number;
  error?: VoiceDictationError | null;
  lowQuota?: VoiceDictationQuota | null;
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
    label: "2. Starting — clicked, waiting for mic (instant yellow circle + flat still halo)",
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
    phase: "listening",
    gestureMode: "locked",
    audioLevel: 0.5,
    elapsedMs: 0,
  },
  {
    id: "listening-peak",
    label: "4. Listening — peak speech volume (+6 px outward halo, 0.60 opacity)",
    draft: "Sounds good, I will review the Artifact right after standup.",
    phase: "listening",
    gestureMode: "locked",
    audioLevel: 1,
    elapsedMs: 0,
  },
  {
    id: "listening-holding",
    label: "5. Listening — press-and-hold push-to-talk (yellow circle + dot & clock popover)",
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
];

const noop = () => undefined;

export function VoiceDictationCase() {
  return (
    <main className="min-h-screen bg-layer-canvas p-6 font-sans text-foreground">
      <div
        data-visual-case={VOICE_DICTATION_CASE_ID}
        className="flex w-[680px] flex-col gap-5 p-4"
      >
        {FIXTURES.map((item) => (
          <section
            key={item.id}
            data-dictation-fixture={item.id}
            className={`${item.narrow ? "w-[380px]" : "w-full"} flex flex-col gap-2 ${item.gestureMode === "holding" ? "pb-1 pt-2" : ""}`}
          >
            <div className={item.gestureMode === "holding" ? "mb-9 text-caption font-semibold text-foreground" : "text-caption font-semibold text-foreground"}>{item.label}</div>
            <ComposerVoiceDictationNotice
              error={item.error ?? null}
              lowQuota={item.lowQuota ?? null}
              onDismissError={noop}
              onDismissLowQuota={noop}
            />
            <Composer>
              <ComposerInput
                readOnly
                value={item.draft}
                placeholder="Message #general"
                rows={1}
              />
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
          </section>
        ))}
      </div>
    </main>
  );
}
