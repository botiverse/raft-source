import assert from "node:assert/strict";
import { vi } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import "../../../../tests/helpers/domSetup";
import { StrictMode, useCallback, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import { MemoryRouter, useLocation } from "react-router-dom";
import { TooltipProvider } from "@botiverse/raft-ui";
import { en } from "../../../i18n/messages/en";
import { zhCn } from "../../../i18n/messages/zh-cn";
import { SettingsPanel } from "../../../components/settings/SettingsPanel";
import { useSidebarRoute } from "../../sidebar/hooks/useSidebarRoute";
import { ThisDeviceVoiceDictationCard } from "../../settings/voice-dictation/ThisDeviceVoiceDictationCard";
import { PersonalDictionaryVoiceDictationCard } from "../../settings/voice-dictation/PersonalDictionaryVoiceDictationCard";
import { VoiceDictationTabContent } from "../../settings/voice-dictation/VoiceDictationTabContent";
import {
  readPreferredVoiceDictationMic,
  writePreferredVoiceDictationMic,
} from "../voiceDictationMicPreferences";
import type { AudioInputDeviceLike, MediaDevicesLike } from "../voiceDictationMicPreferences";
import api from "../../../api/client";
import { useAuthStore } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import { useMessageStore } from "../../../store/messageStore";
import type { Message, SendMessageResult } from "../../../store/messageStore";
import type { VoiceDictationDictionaryEntry, VoiceDictationFeedbackRequest } from "@botiverse/raft-shared";
import { VOICE_DICTATION_DICTIONARY_LIMITS } from "@botiverse/raft-shared/src/voiceDictationDictionary";
import { VOICE_DICTATION_CLIENT_POLICY_DEFAULTS } from "@botiverse/raft-shared/src/voiceDictationPolicy";
import type { ResolvedVoiceDictationClientPolicy } from "@botiverse/raft-shared/src/voiceDictationPolicy";
import {
  resetServerFeatureFlagsForTests,
  resolveServerFeatureFlagsForTests,
  setServerFeatureFlagForTests,
  VOICE_DICTATION_DICTIONARY_FLAG_KEY,
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY,
  VOICE_FEEDBACK_SAMPLE_FLAG_KEY,
} from "../../../store/serverFeatureFlags";
import { resetPrivacyModeForTests, setPrivacyMode } from "../../../store/privacyMode";
import { useServerStore } from "../../../store/serverStore";
import { ShortcutHelpList } from "../../keyboard-shortcuts/ShortcutHelpList";
import { ShortcutSettingsEntry } from "../../keyboard-shortcuts/ShortcutSettingsEntry";
import { publishShortcutUser } from "../../shortcuts/overridesState";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { resetUploadCapability, withUploadCapability } from "../../../../tests/helpers/uploadCapability";
import {
  clearDraftPendingFilesForTests,
  clearFailedSendMentionsForTests,
  getDraftPendingFilesAuthScope,
  getDraftPendingFilesKey,
  saveDraftPendingFiles,
} from "../draftPendingFilesCache";
import { ComposerVoiceDictationComposingOverlay } from "../ComposerVoiceDictationComposingOverlay";
import { ComposerVoiceDictationControls } from "../ComposerVoiceDictationControls";
import { ComposerVoiceDictationNotice } from "../ComposerVoiceDictationNotice";
import { DeferredComposerVoiceDictationNotice } from "../DeferredComposerExtras";
import {
  DICTATION_FEEDBACK_AUTO_DISMISS_MS,
  DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS,
  DICTATION_FEEDBACK_IDLE_COOLDOWN_MS,
  DICTATION_FEEDBACK_THANK_YOU_MS,
  resetVoiceDictationFeedbackPolicyForTest,
} from "../voiceDictationFeedbackPolicy";
import {
  hasSeenVoiceDictationAutoLearnNotice,
  markVoiceDictationAutoLearnNoticeSeen,
  resetVoiceDictationAutoLearnNoticeSeenForTests,
} from "../voiceDictationAutoLearnNotice";
import {
  purgeVoiceDictationDictionaryLearning,
  readVoiceDictationDictionaryDeleteCooldowns,
  readVoiceDictationDictionaryLearningBucket,
  recordVoiceDictationDictionaryCandidates,
  recordVoiceDictationDictionaryDeleteCooldown,
  VOICE_DICTATION_LEARNING_TTL_MS,
} from "../voiceDictationDictionaryLearning";
import type { DictionaryLearningStorageLike } from "../voiceDictationDictionaryLearning";
import {
  resetVoiceDictationDictionaryStoreForTests,
  seedVoiceDictationDictionaryStoreForTests,
  useVoiceDictationDictionaryStore,
} from "../voiceDictationDictionaryStore";
import type { VoiceDictationDictionaryAddResult } from "../voiceDictationDictionaryStore";
import type { VoiceDictationFeedbackDismissReason } from "../voiceDictationFeedbackPolicy";
import { createDictationReusablePool, DictationMicError, releasePrewarmedDictationMic } from "@holtjs/live/dictation";
import type {
  DictationPermit,
  DictationPermitRequestParams,
  DictationV2Permit,
  DictationWebSocketLike,
} from "@holtjs/live/dictation";
import { __setVoiceDictationOutcomeSenderForTest } from "../voiceDictationOutcome";
import type { VoiceDictationOutcomeReport } from "../voiceDictationOutcome";
import { ComposerVoiceDictationRuntime } from "../voiceDictationRuntime";
import type { VoiceDictationRuntimeDeps } from "../voiceDictationRuntime";
import type { VoiceDictationControllerDeps } from "../voiceDictationController";
import {
  buildVoiceDictationReusableScopeKey,
  resetSharedVoiceDictationReusablePoolForTests,
} from "../voiceDictationReusablePool";
import { MessageInput } from "../MessageInput";
import { __resetDeferredUiForTest, armFirstScreenGate, openFirstScreenGate } from "../../../boot/deferredUi";
import { createLazyVoiceDictationHost } from "../voiceDictationLazyHost";
import { __setVoiceDictationEngineLoaderForTest, useComposerVoiceDictation } from "../useComposerVoiceDictation";
import {
  clearVoiceDictationUsedForTests,
  hasUsedVoiceDictation,
  markVoiceDictationUsed,
  VOICE_DICTATION_USED_STORAGE_KEY,
} from "../voiceDictationUsageMarker";
import type { VoiceDictationUsageStorageLike } from "../voiceDictationUsageMarker";
import { isLocallyHandledImportPending } from "../../../utils/dynamicImportRecovery";
import {
  __resetVoiceDictationSessionSeqForTest,
  __setVoiceDictationTraceEmitterForTest,
} from "../../../utils/voiceDictationTrace";
import {
  HALO_OPACITY_MIN,
  HALO_SCALE_MIN,
} from "../voiceDictationPresentation";
import type {
  StartVoiceDictationMicOptions,
  VoiceDictationError,
  VoiceDictationMicCapture,
  VoiceDictationQuota,
  VoiceDictationRefinedEvent,
  VoiceDictationTransport,
  VoiceDictationTransportCallbacks,
} from "../voiceDictationTransport";
import { textareaComposerField } from "../composerField";
import type { ComposerField } from "../composerField";

const fieldRefs = new WeakMap<RefObject<HTMLTextAreaElement | null>, RefObject<ComposerField | null>>();
/** The composer field of a harness textarea ref, one per ref. */
function fieldRefOf(textareaRef: RefObject<HTMLTextAreaElement | null>): RefObject<ComposerField | null> {
  let fieldRef = fieldRefs.get(textareaRef);
  if (!fieldRef) {
    fieldRef = { get current() { return textareaRef.current ? textareaComposerField(textareaRef.current) : null; } };
    fieldRefs.set(textareaRef, fieldRef);
  }
  return fieldRef;
}

const CHANNEL_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_CHANNEL_ID = "22222222-2222-4222-8222-222222222222";
const originalApiGet = api.get;
const originalApiPost = api.post;
const originalApiPatch = api.patch;
const originalApiDelete = api.delete;
const originalMediaDevices = Object.getOwnPropertyDescriptor(window.navigator, "mediaDevices");
const originalAudioContext = Object.getOwnPropertyDescriptor(window, "AudioContext");
const originalAudioWorkletNode = Object.getOwnPropertyDescriptor(window, "AudioWorkletNode");
const originalGlobalAudioContext = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
const originalGlobalAudioWorkletNode = Object.getOwnPropertyDescriptor(globalThis, "AudioWorkletNode");
const originalHasFocus = document.hasFocus;

function installFakeMicApis(getUserMediaImpl?: () => Promise<unknown>) {
  document.hasFocus = () => true;
  Object.defineProperty(window.navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: getUserMediaImpl ?? (async () => ({ getTracks: () => [] })),
    },
  });
  const FakeAudioContext = function FakeAudioContext() {};
  const FakeAudioWorkletNode = function FakeAudioWorkletNode() {};
  Object.defineProperty(window, "AudioContext", { configurable: true, value: FakeAudioContext });
  Object.defineProperty(window, "AudioWorkletNode", { configurable: true, value: FakeAudioWorkletNode });
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: FakeAudioContext });
  Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: FakeAudioWorkletNode });
}

function restoreFakeMicApis() {
  if (originalMediaDevices) {
    Object.defineProperty(window.navigator, "mediaDevices", originalMediaDevices);
  } else {
    delete (window.navigator as { mediaDevices?: unknown }).mediaDevices;
  }
  if (originalAudioContext) {
    Object.defineProperty(window, "AudioContext", originalAudioContext);
  } else {
    delete (window as { AudioContext?: unknown }).AudioContext;
  }
  if (originalAudioWorkletNode) {
    Object.defineProperty(window, "AudioWorkletNode", originalAudioWorkletNode);
  } else {
    delete (window as { AudioWorkletNode?: unknown }).AudioWorkletNode;
  }
  if (originalGlobalAudioContext) {
    Object.defineProperty(globalThis, "AudioContext", originalGlobalAudioContext);
  } else {
    delete (globalThis as { AudioContext?: unknown }).AudioContext;
  }
  if (originalGlobalAudioWorkletNode) {
    Object.defineProperty(globalThis, "AudioWorkletNode", originalGlobalAudioWorkletNode);
  } else {
    delete (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
  }
}

interface FakeTransportHarness {
  transport: VoiceDictationTransport;
  callbacks: VoiceDictationTransportCallbacks | null;
  connectCount: number;
  finishCount: number;
  abortCount: number;
  lastChannelId: string | undefined;
  emitSessionMeta: (meta: { sessionId?: string; streamUrlSource?: string; usedFallback?: boolean }) => void;
  emitClientPolicy: (policy: Partial<ResolvedVoiceDictationClientPolicy>) => void;
  emitReady: () => void;
  emitPartial: (text: string) => void;
  emitFinal: (text: string, id?: number) => void;
  emitRefined: (event: VoiceDictationRefinedEvent) => void;
  emitSnapshot: (snapshot: { text: string; stableLen: number; refined?: boolean }) => void;
  emitFinished: () => void;
  emitQuota: (quota: VoiceDictationQuota) => void;
  emitError: (error: VoiceDictationError) => void;
}

function createFakeTransport(options: { manualFinish?: boolean } = {}): FakeTransportHarness {
  let resolveFinish: (() => void) | null = null;
  const harness: FakeTransportHarness = {
    callbacks: null,
    connectCount: 0,
    finishCount: 0,
    abortCount: 0,
    lastChannelId: undefined,
    transport: {
      connect: async (params, callbacks) => {
        harness.connectCount += 1;
        harness.lastChannelId = params.channelId;
        harness.callbacks = callbacks;
        return {
          sendAudio: () => undefined,
          finish: async () => {
            harness.finishCount += 1;
            if (options.manualFinish) {
              await new Promise<void>((resolve) => {
                resolveFinish = resolve;
              });
            }
          },
          abort: () => {
            harness.abortCount += 1;
            resolveFinish?.();
            resolveFinish = null;
          },
        };
      },
    },
    emitSessionMeta: (meta) => harness.callbacks?.onSessionMeta?.(meta),
    emitClientPolicy: (policy) => harness.callbacks?.onClientPolicy?.({
      ...VOICE_DICTATION_CLIENT_POLICY_DEFAULTS,
      ...policy,
    }),
    emitReady: () => harness.callbacks?.onReady(),
    emitPartial: (text) => harness.callbacks?.onPartial(text),
    emitFinal: (text, id) => harness.callbacks?.onFinal(text, id),
    emitRefined: (event) => harness.callbacks?.onRefined?.(event),
    emitSnapshot: (snapshot) => harness.callbacks?.onSnapshot?.(snapshot),
    emitFinished: () => {
      harness.callbacks?.onFinished();
      resolveFinish?.();
      resolveFinish = null;
    },
    emitQuota: (quota) => harness.callbacks?.onQuota?.(quota),
    emitError: (error) => harness.callbacks?.onError(error),
  };
  return harness;
}

function createFakeMicFactory(failWith?: DictationMicError) {
  let stopCount = 0;
  let flushCount = 0;
  let onChunkRef: StartVoiceDictationMicOptions["onChunk"] | null = null;
  const startMic = async (opts: StartVoiceDictationMicOptions): Promise<VoiceDictationMicCapture> => {
    if (failWith) throw failWith;
    onChunkRef = opts.onChunk;
    return {
      flushAndStop: async () => {
        flushCount += 1;
      },
      stopImmediately: () => {
        stopCount += 1;
      },
    };
  };
  return {
    startMic,
    emitRms: (rms: number) => {
      onChunkRef?.({ pcm16: new ArrayBuffer(3200), rms, sampleCount: 1600 });
    },
    getStopCount: () => stopCount,
    getFlushCount: () => flushCount,
  };
}

function seedStores({
  flagEnabled,
  sampleFlagEnabled = false,
  dictionaryFlagEnabled = false,
  role = "member",
}: {
  flagEnabled: boolean;
  sampleFlagEnabled?: boolean;
  dictionaryFlagEnabled?: boolean;
  role?: "owner" | "admin" | "member" | "guest";
}) {
  api.get = withUploadCapability((async () => ({ data: { agents: [], humans: [] } })) as typeof api.get);
  api.post = (async (url: string, body?: unknown) => {
    if (url === "/feature-flags/evaluate") {
      const keys = (body as { keys?: string[] } | undefined)?.keys ?? [];
      return {
        data: {
          evaluations: keys.map((key) => ({
            key,
            enabled: key === VOICE_DICTATION_FEATURE_FLAG_KEY
              ? flagEnabled
              : key === VOICE_FEEDBACK_SAMPLE_FLAG_KEY
                ? sampleFlagEnabled
                : key === VOICE_DICTATION_DICTIONARY_FLAG_KEY
                  ? dictionaryFlagEnabled
                  : false,
          })),
        },
      };
    }
    throw new Error(`unexpected POST ${url}`);
  }) as typeof api.post;
  useAuthStore.setState({
    user: { id: "user-1", email: "u@example.com", name: "user-1", displayName: "User 1" },
  } as never);
  useServerStore.setState({
    current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role, plan: "free" },
    members: [],
  } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: "server-1", name: "general", type: "channel", archived: false }],
    dmChannels: [],
  } as never);
  const sendMessage = async (): Promise<SendMessageResult> => ({
    messageId: "msg-1",
    pendingMentionActions: [],
    unresolvedMentionHandles: [],
    deliveryWarnings: [],
  });
  useMessageStore.setState({
    drafts: {},
    channelMessages: { [CHANNEL_ID]: [] },
    currentChannelId: CHANNEL_ID,
    messages: [],
    sendMessage,
  } as never);
}

function HookHarness({
  channelId,
  adoptedFromChannelId,
  transport,
  requestPermit,
  startMic,
  httpFallback,
  retentionTtlMs,
  slowFallbackDelayMs,
  fetch: fetchImpl,
  createWebSocket,
  opusEnv,
  holdThresholdMs = 80,
  postStartFocusCheckMs,
  stopPostRollMs,
  deadMicSilenceMs,
  minRecordingMs = 0,
  durationWarningThresholdSeconds,
  parallelConnect,
  onSubmitFeedback,
  onAddDictionaryTerm,
  onOpenVoiceDictationSettings,
  dictionaryLearningStorage,
  now,
  onRender,
}: {
  channelId: string;
  adoptedFromChannelId?: string;
  transport?: VoiceDictationTransport;
  requestPermit?: VoiceDictationControllerDeps["requestPermit"];
  startMic: (opts: StartVoiceDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  httpFallback?: boolean;
  retentionTtlMs?: number;
  slowFallbackDelayMs?: number;
  fetch?: VoiceDictationControllerDeps["fetch"];
  createWebSocket?: VoiceDictationControllerDeps["createWebSocket"];
  opusEnv?: VoiceDictationControllerDeps["opusEnv"];
  holdThresholdMs?: number;
  postStartFocusCheckMs?: number;
  stopPostRollMs?: number;
  deadMicSilenceMs?: number;
  minRecordingMs?: number;
  durationWarningThresholdSeconds?: number;
  parallelConnect?: boolean | "auto";
  onSubmitFeedback?: (serverId: string, payload: VoiceDictationFeedbackRequest) => Promise<void>;
  onAddDictionaryTerm?: (term: string) => Promise<VoiceDictationDictionaryAddResult>;
  onOpenVoiceDictationSettings?: () => void;
  dictionaryLearningStorage?: DictionaryLearningStorageLike | null;
  now?: () => number;
  onRender?: (snap: { phase: string; hasProvisional: boolean }) => void;
}) {
  const [value, setValue] = useState("");
  const valueRef = useRef("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const getValue = useCallback(() => textareaRef.current?.value ?? valueRef.current, []);
  const getTextarea = useCallback(() => textareaRef.current, []);
  const syncComposerValue = useCallback((nextValue: string) => {
    valueRef.current = nextValue;
    setValue(nextValue);
  }, []);
  const dictation = useComposerVoiceDictation({
    channelId,
    adoptedFromChannelId,
    fieldRef: fieldRefOf(textareaRef),
    getValue,
    syncComposerValue,
    transport,
    requestPermit,
    startMic,
    httpFallback,
    retentionTtlMs,
    slowFallbackDelayMs,
    fetch: fetchImpl,
    createWebSocket,
    opusEnv,
    holdThresholdMs,
    postStartFocusCheckMs,
    stopPostRollMs,
    deadMicSilenceMs,
    minRecordingMs,
    durationWarningThresholdSeconds,
    parallelConnect,
    onSubmitFeedback,
    onAddDictionaryTerm,
    onOpenVoiceDictationSettings,
    dictionaryLearningStorage,
    now,
  });
  onRender?.({ phase: dictation.phase, hasProvisional: dictation.state.provisionalRange !== null });

  return (
    <div className="relative">
      {dictation.enabled ? <DeferredComposerVoiceDictationNotice {...dictation.noticeProps} /> : null}
      <div className="relative">
        <textarea
          ref={textareaRef}
          data-testid="harness-textarea"
          value={value}
          onChange={(e) => {
            valueRef.current = e.target.value;
            setValue(e.target.value);
          }}
          onKeyDown={(e) => {
            dictation.handleKeyDown(e);
          }}
          onCompositionStart={dictation.onCompositionStart}
          onCompositionEnd={dictation.onCompositionEnd}
        />
        {dictation.enabled && dictation.state.provisionalRange ? (
          <ComposerVoiceDictationComposingOverlay
            getTextarea={getTextarea}
            provisionalRange={dictation.state.provisionalRange}
            textValue={value}
          />
        ) : null}
      </div>
      {dictation.enabled ? <ComposerVoiceDictationControls {...dictation.controlProps} /> : null}
      <button
        type="button"
        data-testid="harness-submit"
        onClick={() => {
          const sentText = textareaRef.current?.value ?? valueRef.current;
          dictation.endOnSubmit();
          dictation.reportSubmitted(sentText);
          valueRef.current = "";
          setValue("");
        }}
      >
        Submit
      </button>
    </div>
  );
}

afterEach(() => {
  vi.useRealTimers();
  __resetDeferredUiForTest();
  __setVoiceDictationEngineLoaderForTest(null);
  document.hasFocus = originalHasFocus;
  releasePrewarmedDictationMic();
  resetSharedVoiceDictationReusablePoolForTests();
  resetVoiceDictationFeedbackPolicyForTest();
  purgeVoiceDictationDictionaryLearning();
  resetVoiceDictationAutoLearnNoticeSeenForTests();
  clearVoiceDictationUsedForTests();
  resetVoiceDictationDictionaryStoreForTests();
  resetPrivacyModeForTests();
  resetUploadCapability();
  cleanup();
  clearDraftPendingFilesForTests();
  clearFailedSendMentionsForTests();
  restoreFakeMicApis();
  api.get = originalApiGet;
  api.post = originalApiPost;
  api.patch = originalApiPatch;
  api.delete = originalApiDelete;
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
});

test("MessageInput gates the voice dictation button by flag, role, variant, and browser audio APIs", async () => {
  installFakeMicApis();

  // Flag off -> hidden
  seedStores({ flagEnabled: false, role: "member" });
  const first = render(
    <MemoryRouter>
      <MessageInput channelId={CHANNEL_ID} channelName="#general" />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
  await act(async () => {});
  assert.ok(screen.queryByTestId("composer-voice-dictation-button") === null);
  first.unmount();
  resetServerFeatureFlagsForTests();

  // Flag on + guest -> hidden
  seedStores({ flagEnabled: true, role: "guest" });
  const guestView = render(
    <MemoryRouter>
      <MessageInput channelId={CHANNEL_ID} channelName="#general" />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
  await act(async () => {});
  assert.ok(screen.queryByTestId("composer-voice-dictation-button") === null);
  guestView.unmount();
  resetServerFeatureFlagsForTests();

  // Flag on + member + compact -> hidden
  seedStores({ flagEnabled: true, role: "member" });
  const compactView = render(
    <MemoryRouter>
      <MessageInput channelId={CHANNEL_ID} channelName="#general" variant="compact" />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
  await act(async () => {});
  assert.ok(screen.queryByTestId("composer-voice-dictation-button") === null);
  compactView.unmount();
  resetServerFeatureFlagsForTests();

  // Flag on + member + full -> visible
  seedStores({ flagEnabled: true, role: "member" });
  render(
    <MemoryRouter>
      <MessageInput channelId={CHANNEL_ID} channelName="#general" />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
  await waitFor(() => {
    assert.ok(screen.getByTestId("composer-voice-dictation-button"));
  });
});

test("MessageInput shows a dismissible warning banner when microphone permission is denied", async () => {
  const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
  installFakeMicApis(async () => {
    throw denied;
  });
  seedStores({ flagEnabled: true, role: "member" });

  render(
    <MemoryRouter>
      <MessageInput channelId={CHANNEL_ID} channelName="#general" />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(button);

  const banner = await screen.findByTestId("composer-voice-dictation-error");
  assert.match(banner.textContent ?? "", /can't use your microphone/i);

  const closeBtn = screen.getByRole("button", { name: "Dismiss dictation notice" });
  fireEvent.click(closeBtn);
  await waitFor(() => {
    assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);
  });
});

/** The Mic glyph's rendered size + stroke, so phases can be compared (the glyph must not shrink when active). */
function micGlyphMetrics(button: HTMLElement) {
  const svg = button.querySelector("svg");
  assert.ok(svg, "expected a Mic svg inside the dictation button");
  return {
    width: svg.getAttribute("width"),
    height: svg.getAttribute("height"),
    strokeWidth: svg.getAttribute("stroke-width"),
    sizeClass: (svg.getAttribute("class") ?? "").split(/\s+/).filter((c) => /(^|:)size-/.test(c)).join(" "),
  };
}

test("short tap responds immediately with flat halo, animates scale and opacity with speech RMS, streams text, supports Cmd/Ctrl+Z undo, and stops non-blockingly", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
    { wrapper: TestIntlProvider },
  );

  const initialButton = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;

  const idleMic = micGlyphMetrics(initialButton);
  assert.equal(idleMic.width, "18");

  // Short tap immediately shows neutral starting spinner ring (no yellow circle or halo until mic is live).
  fireEvent.pointerDown(initialButton, { button: 0, pointerId: 1, isPrimary: true });
  assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  // The Mic glyph keeps its idle size and stroke across starting and listening (#triage:#667).
  assert.deepEqual(micGlyphMetrics(initialButton), idleMic);
  assert.equal(initialButton.getAttribute("aria-busy"), null);
  await act(async () => {});
  fireEvent.pointerUp(initialButton, { pointerId: 1 });
  await act(async () => {});

  assert.ok(screen.getByTestId("composer-voice-dictation-button") === initialButton);
  assert.equal(fakeTransport.connectCount, 1);
  assert.equal(fakeTransport.lastChannelId, CHANNEL_ID);

  // Already listening with resting flat halo before speech begins (no spinner while WS connects).
  assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null);
  const halo = screen.getByTestId("composer-voice-dictation-halo");
  assert.equal(halo.style.transform, `scale(${Number(HALO_SCALE_MIN.toFixed(3))})`);
  assert.equal(Number(halo.style.opacity), HALO_OPACITY_MIN);

  // Noise below floor keeps halo completely still; speech expands both scale and opacity.
  await act(async () => {
    fakeMic.emitRms(0.01);
  });
  assert.equal(halo.style.transform, `scale(${Number(HALO_SCALE_MIN.toFixed(3))})`);
  assert.equal(Number(halo.style.opacity), HALO_OPACITY_MIN);

  await act(async () => {
    fakeMic.emitRms(0.12);
  });
  const activeScale = Number(/^scale\(([\d.]+)\)$/.exec(halo.style.transform)?.[1] ?? "0");
  const activeOpacity = Number(halo.style.opacity);
  assert.ok(activeScale > HALO_SCALE_MIN + 0.2, `expected halo expansion on speech, got ${activeScale}`);
  assert.ok(activeOpacity > 0.4, `expected brighter halo opacity on speech, got ${activeOpacity}`);
  assert.deepEqual(micGlyphMetrics(initialButton), idleMic);

  await act(async () => {
    fakeTransport.emitReady();
  });
  assert.equal(initialButton.getAttribute("aria-label"), "Stop dictation");
  assert.equal(initialButton.getAttribute("aria-pressed"), "true");
  assert.ok(screen.queryByTestId("composer-voice-dictation-status") === null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-cancel") === null);

  // Live partial then final transcript lands in the textarea.
  await act(async () => {
    fakeTransport.emitPartial("Hello ");
  });
  assert.equal(textarea.value, "Hello ");
  await act(async () => {
    fakeTransport.emitFinal("Hello Raft");
  });
  assert.equal(textarea.value, "Hello Raft");

  // Undo reverts what the session dictated so far.
  fireEvent.keyDown(textarea, { key: "z", code: "KeyZ", metaKey: true });
  await act(async () => {});
  assert.equal(textarea.value, "");

  // Speak again and tap button to stop cleanly.
  await act(async () => {
    fakeTransport.emitFinal("Keep this sentence");
  });
  assert.equal(textarea.value, "Keep this sentence");

  fireEvent.pointerDown(initialButton, { button: 0, pointerId: 2, isPrimary: true });
  fireEvent.pointerUp(initialButton, { pointerId: 2 });
  await waitFor(() => {
    assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  });
  assert.equal(initialButton.getAttribute("aria-pressed"), "false");
  await waitFor(() => {
    assert.equal(fakeTransport.finishCount, 1);
  });
  assert.equal(textarea.value, "Keep this sentence");
});

test("press-and-hold opens a minimal Release to stop popover with active Mic halo and stops on pointer release", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  render(
    <HookHarness
      channelId={CHANNEL_ID}
      transport={fakeTransport.transport}
      startMic={fakeMic.startMic}
      holdThresholdMs={30}
    />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.pointerDown(button, { button: 0, pointerId: 7, isPrimary: true });
  await waitFor(() => {
    assert.equal(fakeTransport.connectCount, 1);
  });
  await act(async () => {
    fakeTransport.emitReady();
  });

  await waitFor(() => {
    const popoverText = screen.getByTestId("composer-voice-dictation-hold-popover").textContent ?? "";
    assert.match(popoverText, /Release to stop/);
    assert.match(popoverText, /0:0\d/);
  });
  assert.equal(button.getAttribute("aria-label"), "Stop dictation");
  assert.equal(button.getAttribute("aria-pressed"), "true");
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));

  fireEvent.pointerUp(button, { pointerId: 7 });
  await waitFor(() => {
    assert.ok(screen.queryByTestId("composer-voice-dictation-hold-popover") === null);
  });
  await waitFor(() => {
    assert.equal(fakeTransport.finishCount, 1);
  });
});

test("Escape cancels partial phrase, channel switch disposes, and low-quota banner shows only near exhaustion", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  const view = render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;

  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitQuota({ used: 10, limit: 240, remaining: 230, resetsAt: "2026-11-27T00:00:00Z" });
    fakeTransport.emitClientPolicy({ quotaWarning: "none" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  await act(async () => {
    fakeTransport.emitQuota({ used: 232, limit: 240, remaining: 8, resetsAt: "2026-11-27T00:00:00Z" });
    fakeTransport.emitClientPolicy({ quotaWarning: "low" });
  });
  const quotaBanner = screen.getByTestId("composer-voice-dictation-quota");
  assert.match(quotaBanner.textContent ?? "", /About 4 minutes of voice dictation left today/i);
  assert.match(quotaBanner.textContent ?? "", /Back (tomorrow )?at /i);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dictation notice" }));
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  // Escalating from server "low" to "critical" re-surfaces the banner even after dismissing "low".
  await act(async () => {
    fakeTransport.emitQuota({ used: 237, limit: 240, remaining: 3, resetsAt: "2026-11-27T00:00:00Z" });
    fakeTransport.emitClientPolicy({ quotaWarning: "critical" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dictation notice" }));
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  await act(async () => {
    fakeTransport.emitFinal("Confirmed.");
    fakeTransport.emitPartial(" draft");
  });
  assert.equal(textarea.value, "Confirmed. draft");
  fireEvent.keyDown(textarea, { key: "Escape", code: "Escape" });
  await act(async () => {});
  assert.equal(textarea.value, "Confirmed.");
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);

  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
  });
  view.rerender(
    <HookHarness channelId={OTHER_CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
  );
  await waitFor(() => {
    assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  });
  assert.ok(fakeTransport.abortCount >= 1);
  assert.ok(fakeMic.getStopCount() >= 1);
});

test("mic error surfaces via ComposerVoiceDictationNotice with helperText recovery copy", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const failingMic = createFakeMicFactory(new DictationMicError("mic_busy"));

  render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={failingMic.startMic} />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(button);

  const errBanner = await screen.findByTestId("composer-voice-dictation-error");
  assert.match(errBanner.textContent ?? "", /Another app is using your microphone/i);
});

test("non-blocking stop returns button to idle immediately, silently applies session refine, takes the session back in one Cmd+Z, and drops refine on manual edit or submit", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport({ manualFinish: true });
  const fakeMic = createFakeMicFactory();

  render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
  textarea.focus();

  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitFinal("呃明天三点开会", 1);
    fakeTransport.emitRefined({ scope: "utterance", id: 1, text: "明天三点开会。", raw: "呃明天三点开会" });
    fakeTransport.emitFinal("不对改四点", 2);
  });
  assert.equal(textarea.value, "明天三点开会。不对改四点");

  // Click stop -> button immediately returns to idle (no blocking spinner or aria-busy).
  fireEvent.click(button);
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.equal(button.getAttribute("aria-busy"), null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);

  await act(async () => {
    fakeTransport.emitRefined({ scope: "session", text: "明天四点开会。", raw: "呃明天三点开会不对改四点" });
    fakeTransport.emitFinished();
  });
  assert.equal(textarea.value, "明天四点开会。");
  assert.equal(textarea.selectionEnd, "明天四点开会。".length);

  // One Cmd+Z takes back the whole session: both utterances and the refinement.
  fireEvent.keyDown(textarea, { key: "z", code: "KeyZ", metaKey: true });
  await act(async () => {});
  assert.equal(textarea.value, "");

  // Second run: editing after non-blocking stop discards background session refine.
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitFinal("呃测试句", 1);
  });
  fireEvent.click(button);
  assert.equal(button.getAttribute("aria-pressed"), "false");

  fireEvent.change(textarea, { target: { value: "呃测试句（手改）" } });
  await act(async () => {
    fakeTransport.emitRefined({ scope: "session", text: "测试句。", raw: "呃测试句" });
    fakeTransport.emitFinished();
  });
  assert.equal(textarea.value, "呃测试句（手改）");

  // Third run: submitting immediately after stop discards background session refine.
  fireEvent.change(textarea, { target: { value: "" } });
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitFinal("发出这条消息", 1);
  });
  fireEvent.click(button);
  fireEvent.click(screen.getByTestId("harness-submit"));
  await act(async () => {
    fakeTransport.emitRefined({ scope: "session", text: "发出这条消息。", raw: "发出这条消息" });
    fakeTransport.emitFinished();
  });
  assert.equal(textarea.value, "");
});

test("window blur stops active click-to-lock listening silently while preserving startup when permission prompt returns focus", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  let resolveMic: ((capture: VoiceDictationMicCapture) => void) | null = null;
  let flushCount = 0;
  let stopCount = 0;
  const deferredMic = () => new Promise<VoiceDictationMicCapture>((resolve) => {
    resolveMic = resolve;
  });

  render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={deferredMic} />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;

  // Short tap while mic permission dialog is open: neutral starting spinner shows immediately (no yellow halo yet),
  // and window blur during "starting" must NOT abort startup.
  fireEvent.pointerDown(button, { button: 0, pointerId: 3, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 3 });
  await act(async () => {});
  assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);

  fireEvent.blur(window);
  await act(async () => {});
  assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  assert.equal(fakeTransport.abortCount, 0);

  // Permission dialog closes, focus returns, mic resolves -> listening stays active.
  document.hasFocus = () => true;
  await act(async () => {
    resolveMic?.({
      flushAndStop: async () => { flushCount += 1; },
      stopImmediately: () => { stopCount += 1; },
    });
  });
  await waitFor(() => {
    assert.equal(fakeTransport.connectCount, 1);
  });
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitFinal("Recorded before switching apps");
  });
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));
  assert.equal(textarea.value, "Recorded before switching apps");

  // Switching away (window blur) stops locked dictation silently back to idle keeping text.
  fireEvent.blur(window);
  await waitFor(() => {
    assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  });
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);
  assert.equal(flushCount, 1);
  assert.equal(stopCount, 0);
  assert.equal(fakeTransport.finishCount, 1);
  assert.equal(textarea.value, "Recorded before switching apps");
});

test("post-start focus check stops dictation if window stays unfocused after starting resolves", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  let resolveMic: ((capture: VoiceDictationMicCapture) => void) | null = null;
  let flushCount = 0;
  const deferredMic = () => new Promise<VoiceDictationMicCapture>((resolve) => {
    resolveMic = resolve;
  });

  render(
    <HookHarness
      channelId={CHANNEL_ID}
      transport={fakeTransport.transport}
      startMic={deferredMic}
      postStartFocusCheckMs={25}
    />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");

  // User clicks Mic, then switches to another app while mic is still starting
  // (no later blur event arrives once listening starts).
  fireEvent.pointerDown(button, { button: 0, pointerId: 4, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 4 });
  await act(async () => {});
  document.hasFocus = () => false;
  fireEvent.blur(window);

  await act(async () => {
    resolveMic?.({
      flushAndStop: async () => { flushCount += 1; },
      stopImmediately: () => undefined,
    });
  });
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));

  // Shortly after entering listening, post-start focus check sees the window is
  // still unfocused and stops dictation cleanly with no error banner.
  await waitFor(() => {
    assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  });
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);
  assert.equal(flushCount, 1);

  // Companion case: if the permission prompt returns focus right after
  // starting resolves, dictation stays active instead of stopping.
  fireEvent.pointerDown(button, { button: 0, pointerId: 5, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 5 });
  await act(async () => {});
  document.hasFocus = () => false;
  await act(async () => {
    resolveMic?.({
      flushAndStop: async () => { flushCount += 1; },
      stopImmediately: () => undefined,
    });
  });
  document.hasFocus = () => true;
  fireEvent.focus(window);
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));
  assert.equal(button.getAttribute("aria-pressed"), "true");
  assert.equal(flushCount, 1);
});

test("voice dictation runtime stays reactive across React StrictMode mount/unmount/remount", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  render(
    <StrictMode>
      <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />
    </StrictMode>,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(button);
  await waitFor(() => {
    assert.equal(fakeTransport.connectCount, 1);
  });

  const halo = screen.getByTestId("composer-voice-dictation-halo");
  await act(async () => {
    fakeMic.emitRms(0.14);
  });
  const activeScale = Number(/^scale\(([\d.]+)\)$/.exec(halo.style.transform)?.[1] ?? "0");
  assert.ok(activeScale > HALO_SCALE_MIN + 0.2, `expected halo expansion under StrictMode, got ${activeScale}`);
});

test("stopping early and typing after dictated text keeps late final ahead of typing and preserves caret while dropping refine", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
  textarea.focus();

  // Start dictation, receive partial, click stop immediately.
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitPartial("Please ship it");
  });
  assert.equal(textarea.value, "Please ship it");

  fireEvent.click(button);
  assert.equal(button.getAttribute("aria-pressed"), "false");

  // User immediately types " XYZ" after the dictated span with caret at end.
  const userTyped = "Please ship it XYZ";
  fireEvent.change(textarea, { target: { value: userTyped } });
  textarea.setSelectionRange(userTyped.length, userTyped.length);

  // Late final arrives -> inserted before " XYZ", caret shifts right after "XYZ".
  await act(async () => {
    fakeTransport.emitFinal("Please ship it on Friday.", 1);
  });
  assert.equal(textarea.value, "Please ship it on Friday. XYZ");
  assert.equal(textarea.selectionStart, textarea.value.length);
  assert.equal(textarea.selectionEnd, textarea.value.length);

  // Late refine arrives -> still discarded because user already edited after stopping.
  await act(async () => {
    fakeTransport.emitRefined({
      scope: "session",
      text: "Please ship it on Friday!",
      raw: "Please ship it on Friday.",
    });
    fakeTransport.emitFinished();
  });
  assert.equal(textarea.value, "Please ship it on Friday. XYZ");
  assert.equal(textarea.selectionEnd, textarea.value.length);
});

test("selecting dictated tail defers late final until collapse or pre-send and includes it in the submitted message", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport({ manualFinish: true });
  const fakeMic = createFakeMicFactory();
  const sentMessages: string[] = [];

  function PreSendHarness() {
    const [value, setValue] = useState("");
    const valueRef = useRef("");
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const getValue = useCallback(() => textareaRef.current?.value ?? valueRef.current, []);
    const syncComposerValue = useCallback((nextValue: string) => {
      valueRef.current = nextValue;
      setValue(nextValue);
    }, []);
    const dictation = useComposerVoiceDictation({
      channelId: CHANNEL_ID,
      fieldRef: fieldRefOf(textareaRef),
      getValue,
      syncComposerValue,
      transport: fakeTransport.transport,
      startMic: fakeMic.startMic,
    });
    return (
      <div>
        <textarea
          ref={textareaRef}
          data-testid="presend-textarea"
          value={value}
          onChange={(e) => {
            valueRef.current = e.target.value;
            setValue(e.target.value);
          }}
        />
        {dictation.enabled ? <ComposerVoiceDictationControls {...dictation.controlProps} /> : null}
        <button
          type="button"
          data-testid="presend-submit"
          onClick={() => {
            dictation.endOnSubmit();
            sentMessages.push(textareaRef.current?.value ?? valueRef.current);
            valueRef.current = "";
            setValue("");
          }}
        >
          Send
        </button>
      </div>
    );
  }

  render(<PreSendHarness />, { wrapper: TestIntlProvider });
  const button = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("presend-textarea") as HTMLTextAreaElement;
  textarea.focus();

  // Run 1: select tail -> late final arrives -> finished -> ArrowLeft collapses -> late final appears, caret stays at collapse pos.
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitPartial("Please ship");
  });
  fireEvent.click(button);
  textarea.setSelectionRange(7, 11);
  await act(async () => {
    fakeTransport.emitFinal("Please ship it on Friday.", 1);
    fakeTransport.emitFinished();
  });
  assert.equal(textarea.value, "Please ship");

  await act(async () => {
    textarea.setSelectionRange(7, 7);
    fireEvent.keyUp(textarea, { key: "ArrowLeft" });
  });
  assert.equal(textarea.value, "Please ship it on Friday.");
  assert.equal(textarea.selectionStart, 7);
  assert.equal(textarea.selectionEnd, 7);

  // Clear Run 1 via submit, then Run 2: select tail -> late final arrives -> finished -> submit before collapsing -> deferred final flushes into sent payload!
  fireEvent.click(screen.getByTestId("presend-submit"));
  assert.deepEqual(sentMessages, ["Please ship it on Friday."]);
  assert.equal(textarea.value, "");
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitPartial("Hello composer.");
  });
  fireEvent.click(button);
  textarea.setSelectionRange(11, 15);
  await act(async () => {
    fakeTransport.emitFinal("Hello composer. Please ship it on.", 1);
    fakeTransport.emitFinished();
  });
  assert.equal(textarea.value, "Hello composer.");

  fireEvent.click(screen.getByTestId("presend-submit"));
  assert.deepEqual(sentMessages, [
    "Please ship it on Friday.",
    "Hello composer. Please ship it on.",
  ]);
  assert.equal(textarea.value, "");
});

test("submitting sends visible text immediately (WYSIWYG) both post-stop and while mic is active (#wg-live:#32)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport({ manualFinish: true });
  const fakeMic = createFakeMicFactory();
  const sentMessages: string[] = [];

  function WysiwygSubmitHarness() {
    const [value, setValue] = useState("");
    const valueRef = useRef("");
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const getValue = useCallback(() => textareaRef.current?.value ?? valueRef.current, []);
    const getTextarea = useCallback(() => textareaRef.current, []);
    const syncComposerValue = useCallback((nextValue: string) => {
      valueRef.current = nextValue;
      setValue(nextValue);
    }, []);
    const dictation = useComposerVoiceDictation({
      channelId: CHANNEL_ID,
      fieldRef: fieldRefOf(textareaRef),
      getValue,
      syncComposerValue,
      transport: fakeTransport.transport,
      startMic: fakeMic.startMic,
    });
    const submit = () => {
      dictation.endOnSubmit();
      sentMessages.push(textareaRef.current?.value ?? valueRef.current);
      valueRef.current = "";
      setValue("");
    };
    return (
      <div>
        <div className="relative">
          <textarea
            ref={textareaRef}
            data-testid="wait-textarea"
            value={value}
            onChange={(e) => {
              valueRef.current = e.target.value;
              setValue(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              }
            }}
          />
          {dictation.enabled && dictation.state.provisionalRange ? (
            <ComposerVoiceDictationComposingOverlay
              getTextarea={getTextarea}
              provisionalRange={dictation.state.provisionalRange}
              textValue={value}
            />
          ) : null}
        </div>
        {dictation.enabled ? <ComposerVoiceDictationControls {...dictation.controlProps} /> : null}
        <button
          type="button"
          data-testid="wait-submit"
          onClick={submit}
        >
          Send
        </button>
      </div>
    );
  }

  render(<WysiwygSubmitHarness />, { wrapper: TestIntlProvider });
  const button = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("wait-textarea") as HTMLTextAreaElement;
  const submitBtn = screen.getByTestId("wait-submit") as HTMLButtonElement;
  textarea.focus();

  // Case 1: stop with provisional underline still showing -> Send sends visible text immediately without blocking.
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitPartial("Please ship");
  });
  fireEvent.click(button);
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.ok(screen.getByTestId("composer-voice-dictation-provisional-underline"), "underline remains mounted after stop until refined");

  fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
  await act(async () => {});
  assert.deepEqual(sentMessages, ["Please ship"], "Send immediately sends what is currently visible");
  assert.equal(textarea.value, "");
  assert.equal(submitBtn.disabled, false);
  assert.equal(submitBtn.getAttribute("aria-busy"), null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null, "submit clears underline");
  assert.ok(fakeTransport.abortCount >= 1);

  // Late final/refine after submit must not repopulate the cleared box.
  await act(async () => {
    fakeTransport.emitFinal("Please ship it on Friday.", 1);
  });
  assert.equal(textarea.value, "");

  // Case 2: Send while mic is still actively listening sends visible text immediately (unified WYSIWYG, #wg-live:#32),
  // stops mic & aborts transport synchronously without disabling Send or showing a spinner, and ignores late finals.
  const abortsBeforeActiveSubmit = fakeTransport.abortCount;
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitPartial("Live tex");
  });
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));
  assert.ok(screen.getByTestId("composer-voice-dictation-provisional-underline"));

  fireEvent.click(submitBtn);
  await act(async () => {});
  assert.deepEqual(sentMessages, ["Please ship", "Live tex"], "active-mic Send sends visible text immediately without waiting");
  assert.equal(textarea.value, "");
  assert.equal(submitBtn.disabled, false, "Send button never disables or spins during active-mic submit");
  assert.equal(submitBtn.getAttribute("aria-busy"), null);
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null, "mic returns to idle immediately");
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null, "submit clears underline");
  assert.equal(fakeTransport.abortCount, abortsBeforeActiveSubmit + 1, "active transport aborted immediately on submit");

  // Late final arriving after instant active-mic submit must not repopulate the cleared box.
  await act(async () => {
    fakeTransport.emitFinal("Live text!", 1);
  });
  assert.equal(textarea.value, "");
});

test("v2 notice severity & mic disable state: session_limit_reached is info, quota_exceeded disables mic while busy/unavailable stay clickable", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");

  // 1. session_limit_reached -> info banner (blue), spoken text preserved, mic remains clickable.
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitFinal("Kept transcript.", 1);
    fakeTransport.emitError({ code: "session_limit_reached" });
  });
  const limitBanner = await screen.findByTestId("composer-voice-dictation-error");
  assert.match(limitBanner.textContent ?? "", /tap the mic to continue/i);
  assert.notEqual(button.getAttribute("aria-disabled"), "true");

  // 2. busy -> warning banner, mic remains clickable so user can retry.
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitError({ code: "busy" });
  });
  const busyBanner = await screen.findByTestId("composer-voice-dictation-error");
  assert.match(busyBanner.textContent ?? "", /busy right now/i);
  assert.notEqual(button.getAttribute("aria-disabled"), "true");

  // 3. quota_exceeded -> warning banner + disabled mic (focusableWhenDisabled), inert on click, persists after dismiss.
  const futureReset = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitError({
      code: "quota_exceeded",
      quota: { used: 7200, limit: 7200, resetsAt: futureReset, unit: "seconds" },
    });
  });
  const quotaBanner = await screen.findByTestId("composer-voice-dictation-error");
  assert.match(quotaBanner.textContent ?? "", /voice dictation limit is reached/i);
  assert.equal(button.getAttribute("aria-disabled"), "true");

  const startCountBeforeDisabledClick = fakeTransport.startCount;
  fireEvent.click(button);
  await act(async () => {});
  assert.equal(fakeTransport.startCount, startCountBeforeDisabledClick, "disabled mic must not start a session");

  // Dismissing the banner keeps the mic disabled until reset.
  const closeBtn = quotaBanner.querySelector("button");
  assert.ok(closeBtn, "expected dismiss button on quota banner");
  fireEvent.click(closeBtn);
  await act(async () => {});
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);
  assert.equal(button.getAttribute("aria-disabled"), "true");
});

test("real AxiosError 429 dictation_quota_exceeded flows through direct transport to disable mic and show reset copy", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeMic = createFakeMicFactory();
  const futureReset = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const config = { headers: new AxiosHeaders() };
  render(
    <HookHarness
      channelId={CHANNEL_ID}
      requestPermit={async () => {
        throw new AxiosError(
          "Request failed with status code 429",
          AxiosError.ERR_BAD_REQUEST,
          config,
          undefined,
          {
            status: 429,
            statusText: "Too Many Requests",
            headers: {},
            config,
            data: {
              code: "dictation_quota_exceeded",
              details: { usedSeconds: 7200, limitSeconds: 7200, resetsAt: futureReset },
            },
          },
        );
      }}
      startMic={fakeMic.startMic}
    />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(button);

  const quotaBanner = await screen.findByTestId("composer-voice-dictation-error");
  assert.match(quotaBanner.textContent ?? "", /Today's voice dictation limit is reached/i);
  assert.match(quotaBanner.textContent ?? "", /Back (tomorrow )?at /i);
  assert.equal(button.getAttribute("aria-disabled"), "true");
});

test("first press before deferred dictation engine loads shows starting immediately, starts locked on tap, and includes chunk wait in mic_start_ms", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();
  const emitted: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  __resetVoiceDictationSessionSeqForTest();
  __setVoiceDictationTraceEmitterForTest((name, attrs) => emitted.push({ name, attrs }));

  let resolveEngine!: (mod: typeof import("../voiceDictationEngine")) => void;
  __setVoiceDictationEngineLoaderForTest(() => new Promise((resolve) => {
    resolveEngine = resolve;
  }));

  try {
    render(
      <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
      { wrapper: TestIntlProvider },
    );
    const controls = await screen.findByTestId("composer-voice-dictation-controls");
    const button = await screen.findByTestId("composer-voice-dictation-button");

    // Short tap before engine resolves: immediate starting feedback, no dead button.
    fireEvent.pointerDown(button, { button: 0, pointerId: 1, isPrimary: true });
    assert.equal(controls.getAttribute("data-dictation-phase"), "starting");
    assert.equal(controls.getAttribute("data-dictation-gesture"), "pending_hold");
    fireEvent.pointerUp(button, { pointerId: 1 });
    fireEvent.click(button);
    assert.equal(controls.getAttribute("data-dictation-phase"), "starting");
    assert.equal(controls.getAttribute("data-dictation-gesture"), "locked");

    // Simulate a brief chunk-load delay before the engine resolves.
    await act(() => new Promise((resolve) => setTimeout(resolve, 40)));
    const realEngine = await import("../voiceDictationEngine");
    await act(async () => {
      resolveEngine(realEngine);
      await Promise.resolve();
    });

    await waitFor(() => {
      assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
    });
    assert.equal(controls.getAttribute("data-dictation-gesture"), "locked");
    assert.equal(fakeTransport.connectCount, 1);

    await act(async () => {
      fakeTransport.emitReady();
    });

    // Stop and settle background finish, then verify mic_start_ms honestly includes the >=30 ms chunk-load wait.
    fireEvent.click(button);
    await act(async () => {
      fakeTransport.emitFinished();
    });
    await waitFor(() => {
      assert.equal(emitted.length, 1);
    });
    assert.equal(emitted[0]?.attrs.stopped_by, "button");
    assert.equal(emitted[0]?.attrs.session_seq, 1);
    assert.equal(emitted[0]?.attrs.engine_preloaded, false);
    assert.ok(Number(emitted[0]?.attrs.engine_load_ms) >= 30, `expected engine_load_ms >= 30, got ${String(emitted[0]?.attrs.engine_load_ms)}`);
    assert.ok(Number(emitted[0]?.attrs.mic_start_ms) >= 30, `expected mic_start_ms >= 30, got ${String(emitted[0]?.attrs.mic_start_ms)}`);
    assert.ok(Number(emitted[0]?.attrs.connect_ms) >= 30, `expected connect_ms >= 30, got ${String(emitted[0]?.attrs.connect_ms)}`);

    // Second session in the same tab hits the already-loaded engine synchronously.
    fireEvent.click(button);
    await waitFor(() => {
      assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
    });
    await act(async () => {
      fakeTransport.emitReady();
    });
    fireEvent.click(button);
    await act(async () => {
      fakeTransport.emitFinished();
    });
    await waitFor(() => {
      assert.equal(emitted.length, 2);
    });
    assert.equal(emitted[1]?.attrs.session_seq, 2);
    assert.equal(emitted[1]?.attrs.engine_preloaded, true);
    assert.equal(emitted[1]?.attrs.engine_load_ms, 0);
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
    __setVoiceDictationTraceEmitterForTest(null);
    __resetVoiceDictationSessionSeqForTest();
  }
});

test("press-and-hold released past threshold before deferred engine loads aborts cleanly instead of locking recording open", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  let resolveEngine!: (mod: typeof import("../voiceDictationEngine")) => void;
  __setVoiceDictationEngineLoaderForTest(() => new Promise((resolve) => {
    resolveEngine = resolve;
  }));

  try {
    render(
      <HookHarness
        channelId={CHANNEL_ID}
        transport={fakeTransport.transport}
        startMic={fakeMic.startMic}
        holdThresholdMs={30}
      />,
      { wrapper: TestIntlProvider },
    );
    const controls = await screen.findByTestId("composer-voice-dictation-controls");
    const button = await screen.findByTestId("composer-voice-dictation-button");

    fireEvent.pointerDown(button, { button: 0, pointerId: 2, isPrimary: true });
    assert.equal(controls.getAttribute("data-dictation-phase"), "starting");
    // Hold past holdThresholdMs and release BEFORE chunk resolves.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.equal(controls.getAttribute("data-dictation-gesture"), "holding");
    fireEvent.pointerUp(button, { pointerId: 2 });
    assert.equal(controls.getAttribute("data-dictation-phase"), "idle");

    const realEngine = await import("../voiceDictationEngine");
    await act(async () => {
      resolveEngine(realEngine);
      await Promise.resolve();
    });

    assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
    assert.equal(fakeTransport.connectCount, 0, "released hold-to-talk must never start recording late");
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
  }
});

test("failed deferred dictation engine load surfaces recovery banner, emits error telemetry, and recovers on retry", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();
  const emitted: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  __resetVoiceDictationSessionSeqForTest();
  __setVoiceDictationTraceEmitterForTest((name, attrs) => emitted.push({ name, attrs }));

  let attempt = 0;
  let rejectFirst!: (err: Error) => void;
  __setVoiceDictationEngineLoaderForTest(() => {
    attempt += 1;
    if (attempt === 1) {
      return new Promise((_, reject) => {
        rejectFirst = reject;
      });
    }
    return import("../voiceDictationEngine");
  });

  try {
    render(
      <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
      { wrapper: TestIntlProvider },
    );
    const controls = await screen.findByTestId("composer-voice-dictation-controls");
    const button = await screen.findByTestId("composer-voice-dictation-button");

    fireEvent.click(button);
    assert.equal(controls.getAttribute("data-dictation-phase"), "starting");

    await act(async () => {
      rejectFirst(new TypeError("Failed to fetch dynamically imported module"));
      await Promise.resolve();
    });

    const banner = await screen.findByTestId("composer-voice-dictation-error");
    assert.ok(banner.textContent && banner.textContent.length > 0);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.attrs.session_seq, 1);
    assert.equal(emitted[0]?.attrs.stopped_by, "error");
    assert.equal(emitted[0]?.attrs.error_code, "failed");
    assert.equal(emitted[0]?.attrs.engine_preloaded, false);
    assert.equal(emitted[0]?.attrs.engine_load_ms, null);
    assert.equal(emitted[0]?.attrs.permit_ms, null);
    assert.equal(emitted[0]?.attrs.ws_open_ms, null);
    assert.equal(emitted[0]?.attrs.ready_wait_ms, null);

    // Next press retries cleanly and enters listening.
    fireEvent.click(button);
    await waitFor(() => {
      assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
    });
    assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);
    assert.equal(fakeTransport.connectCount, 1);
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
    __setVoiceDictationTraceEmitterForTest(null);
    __resetVoiceDictationSessionSeqForTest();
  }
});

test("chunk resolving between pointerup and trailing click does not immediately stop the new locked session", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  let resolveEngine!: (mod: typeof import("../voiceDictationEngine")) => void;
  __setVoiceDictationEngineLoaderForTest(() => new Promise((resolve) => {
    resolveEngine = resolve;
  }));

  try {
    render(
      <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
      { wrapper: TestIntlProvider },
    );
    const controls = await screen.findByTestId("composer-voice-dictation-controls");
    const button = await screen.findByTestId("composer-voice-dictation-button");

    // 1. User taps and releases before chunk resolves.
    fireEvent.pointerDown(button, { button: 0, pointerId: 3, isPrimary: true });
    fireEvent.pointerUp(button, { pointerId: 3 });

    // 2. Engine chunk resolves in the microtask BEFORE the browser delivers the trailing click.
    const realEngine = await import("../voiceDictationEngine");
    await act(async () => {
      resolveEngine(realEngine);
      await Promise.resolve();
    });
    await waitFor(() => {
      assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
    });

    // 3. Delayed trailing click (e.g. Electron/macOS) arrives after chunk resolved: MUST be suppressed.
    await act(() => new Promise((resolve) => setTimeout(resolve, 25)));
    fireEvent.click(button);
    assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
    assert.equal(controls.getAttribute("data-dictation-gesture"), "locked");
    assert.equal(fakeMic.getFlushCount(), 0);
    assert.equal(fakeMic.getStopCount(), 0);
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
  }
});

test("in-flight background prewarm stays locally handled when user clicks mid-flight and the chunk fails", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();
  const emitted: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  __resetVoiceDictationSessionSeqForTest();
  __setVoiceDictationTraceEmitterForTest((name, attrs) => emitted.push({ name, attrs }));

  let rejectPrewarm!: (err: Error) => void;
  __setVoiceDictationEngineLoaderForTest(() => new Promise((_, reject) => {
    rejectPrewarm = reject;
  }));

  try {
    render(
      <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
      { wrapper: TestIntlProvider },
    );
    const button = await screen.findByTestId("composer-voice-dictation-button");
    // Background prewarm started on mount and is wrapped in importHandledLocally.
    assert.equal(isLocallyHandledImportPending(), true);

    // User presses mic while background prewarm is still in flight; then that fetch fails.
    fireEvent.click(button);
    await act(async () => {
      rejectPrewarm(new TypeError("Failed to fetch dynamically imported module"));
      await Promise.resolve();
    });

    assert.equal(isLocallyHandledImportPending(), false);
    const banner = await screen.findByTestId("composer-voice-dictation-error");
    assert.ok(banner.textContent && banner.textContent.length > 0);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.attrs.session_seq, 1);
    assert.equal(emitted[0]?.attrs.stopped_by, "error");
    assert.equal(emitted[0]?.attrs.error_code, "failed");
    assert.equal(emitted[0]?.attrs.engine_preloaded, false);
    assert.equal(emitted[0]?.attrs.engine_load_ms, null);
    assert.equal(emitted[0]?.attrs.permit_ms, null);
    assert.equal(emitted[0]?.attrs.ws_open_ms, null);
    assert.equal(emitted[0]?.attrs.ready_wait_ms, null);
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
    __setVoiceDictationTraceEmitterForTest(null);
    __resetVoiceDictationSessionSeqForTest();
  }
});

test("pointer click (detail > 0) arriving past the suppression window never stops locked dictation or double-toggles lazy host", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
    { wrapper: TestIntlProvider },
  );

  const controls = await screen.findByTestId("composer-voice-dictation-controls");
  const button = await screen.findByTestId("composer-voice-dictation-button");

  // Short pointer tap locks dictation.
  fireEvent.pointerDown(button, { button: 0, pointerId: 9, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 9 });
  await waitFor(() => {
    assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
  });
  assert.equal(controls.getAttribute("data-dictation-gesture"), "locked");

  // Even after the 200 ms timer window has elapsed, a pointer-originated click
  // (`detail: 1`) must never stop the active locked session.
  await act(() => new Promise((resolve) => setTimeout(resolve, 230)));
  fireEvent.click(button, { detail: 1 });
  assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
  assert.equal(controls.getAttribute("data-dictation-gesture"), "locked");
  assert.equal(fakeMic.getFlushCount(), 0);

  // Keyboard activation (`detail: 0`) still stops cleanly (entering finishing until transport settles).
  fireEvent.click(button, { detail: 0 });
  assert.equal(controls.getAttribute("data-dictation-phase"), "finishing");
  await waitFor(() => {
    assert.equal(fakeMic.getFlushCount(), 1);
  });
  await act(async () => {
    fakeTransport.emitReady();
  });
  await waitFor(() => {
    assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
  });
});

test("post-dictation floating feedback stays hidden until send/abandon, respects flag/privacy gates, defaults consent unchecked, and includes sample only on opt-in", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, sampleFlagEnabled: false, role: "member" });
  const fakeTransportOff = createFakeTransport();
  const fakeMicOff = createFakeMicFactory();

  // 1. Flag off -> overlay never appears after dictation completes or submits.
  const firstRender = render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransportOff.transport} startMic={fakeMicOff.startMic} />,
    { wrapper: TestIntlProvider },
  );
  const btnOff = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(btnOff);
  await waitFor(() => assert.ok(fakeTransportOff.callbacks !== null));
  act(() => {
    fakeTransportOff.emitSessionMeta({ sessionId: "jti_hidden" });
    fakeTransportOff.emitReady();
    fakeTransportOff.emitFinal("hello raft", 1);
    fakeTransportOff.emitFinished();
  });
  await waitFor(() => assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "idle"));
  fireEvent.click(screen.getByTestId("harness-submit"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "feedback overlay must stay hidden when sample flag is off");
  firstRender.unmount();

  // 2. Flag on, privacy mode on -> hidden even after send. Once privacy mode is off, floating overlay appears with unchecked consent.
  resetServerFeatureFlagsForTests();
  seedStores({ flagEnabled: true, sampleFlagEnabled: true, role: "member" });
  setPrivacyMode(true);
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();
  const submitted: Array<{ serverId: string; payload: VoiceDictationFeedbackRequest }> = [];
  let nowMs = 1_000_000;

  render(
    <HookHarness
      channelId={CHANNEL_ID}
      transport={fakeTransport.transport}
      startMic={fakeMic.startMic}
      now={() => nowMs}
      onSubmitFeedback={async (serverId, payload) => {
        submitted.push({ serverId, payload });
      }}
    />,
    { wrapper: TestIntlProvider },
  );

  const btn = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(btn);
  await waitFor(() => assert.ok(fakeTransport.callbacks !== null));
  act(() => {
    fakeTransport.emitSessionMeta({ sessionId: "jti_internal_1" });
    fakeTransport.emitReady();
    fakeTransport.emitFinal("open rafted", 1);
    fakeTransport.emitRefined({ scope: "session", raw: "open rafted", text: "Open rafted." });
    fakeTransport.emitFinished();
  });
  await waitFor(() => assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "idle"));
  // Before send/abandon, prompt stays hidden so post-dictation editing is never interrupted.
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "feedback overlay must wait until send or abandon");
  fireEvent.click(screen.getByTestId("harness-submit"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "feedback overlay must stay hidden under privacy mode");

  act(() => {
    resetPrivacyModeForTests();
    setPrivacyMode(false);
  });

  const feedbackOverlay = await screen.findByTestId("composer-voice-dictation-feedback");
  assert.equal(feedbackOverlay.getAttribute("data-feedback-overlay"), "floating");
  const anchor = screen.getByTestId("composer-voice-dictation-feedback-anchor");
  const popover = screen.getByTestId("composer-voice-dictation-feedback-popover");
  assert.equal(popover.getAttribute("data-slot"), "popover-content", "feedback overlay must render in a portaled raft-ui PopoverContent");
  assert.ok(!anchor.contains(popover), "portaled popover must not sit inside the composer flex column");

  const openBtn = screen.getByTestId("composer-voice-dictation-feedback-open");
  fireEvent.click(openBtn);
  const consentBox = screen.getByTestId("composer-voice-dictation-feedback-consent");
  assert.equal(consentBox.getAttribute("aria-checked"), "false", "sample consent must default to unchecked");

  fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-tag-wrong_word"));
  fireEvent.change(screen.getByTestId("composer-voice-dictation-feedback-note"), { target: { value: "  heard rafted  " } });
  fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-submit"));

  await waitFor(() => assert.ok(screen.queryByTestId("composer-voice-dictation-feedback-saved") !== null));
  assert.deepEqual(submitted[0], {
    serverId: "server-1",
    payload: {
      sessionId: "jti_internal_1",
      rating: "bad",
      tags: ["wrong_word"],
      note: "heard rafted",
    },
  });

  // 3. Second dictation after the 15-min explicit cooldown -> checking consent sends sample with raw + refined + sent text.
  nowMs += DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS;
  fireEvent.click(btn);
  await waitFor(() => assert.equal(fakeTransport.connectCount, 2));
  act(() => {
    fakeTransport.emitSessionMeta({ sessionId: "jti_internal_2" });
    fakeTransport.emitReady();
    fakeTransport.emitFinal("second raw", 1);
    fakeTransport.emitRefined({ scope: "session", raw: "second raw", text: "Second refined." });
    fakeTransport.emitFinished();
  });
  await waitFor(() => assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "idle"));
  fireEvent.click(screen.getByTestId("harness-submit"));

  fireEvent.click(await screen.findByTestId("composer-voice-dictation-feedback-open"));
  const consent2 = screen.getByTestId("composer-voice-dictation-feedback-consent");
  assert.equal(consent2.getAttribute("aria-checked"), "false", "consent resets per session");
  fireEvent.click(consent2);
  assert.equal(consent2.getAttribute("aria-checked"), "true");
  fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-submit"));

  await waitFor(() => assert.equal(submitted.length, 2));
  assert.deepEqual(submitted[1], {
    serverId: "server-1",
    payload: {
      sessionId: "jti_internal_2",
      rating: "bad",
      sample: {
        consent: true,
        raw: "second raw",
        refined: "Second refined.",
        sent: "Second refined.",
      },
    },
  });
});

test("floating feedback supports one-click 👍 good, enforces 15-min hard cooldown, and samples 1-in-3 or priority edit/abandon after auto-fade", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, sampleFlagEnabled: true, role: "member" });
  setPrivacyMode(false);
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();
  const submitted: Array<{ serverId: string; payload: VoiceDictationFeedbackRequest }> = [];
  let nowMs = 10_000_000;

  render(
    <HookHarness
      channelId={CHANNEL_ID}
      transport={fakeTransport.transport}
      startMic={fakeMic.startMic}
      now={() => nowMs}
      onSubmitFeedback={async (serverId, payload) => {
        submitted.push({ serverId, payload });
      }}
    />,
    { wrapper: TestIntlProvider },
  );

  const btn = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
  const submitBtn = screen.getByTestId("harness-submit");
  let expectedConnects = 0;

  async function runDictation(sessionId: string, text: string) {
    expectedConnects += 1;
    fireEvent.click(btn);
    await waitFor(() => assert.equal(fakeTransport.connectCount, expectedConnects));
    act(() => {
      fakeTransport.emitSessionMeta({ sessionId });
      fakeTransport.emitReady();
      fakeTransport.emitFinal(text, 1);
      fakeTransport.emitFinished();
    });
    await waitFor(() => assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "idle"));
  }

  // 1. Dictate + send -> click 👍 Good -> sends { sessionId, rating: "good" } with no tags/sample.
  await runDictation("jti_good_1", "ship this now");
  fireEvent.click(submitBtn);
  const goodBtn = await screen.findByTestId("composer-voice-dictation-feedback-good");
  fireEvent.click(goodBtn);
  await waitFor(() => assert.ok(screen.queryByTestId("composer-voice-dictation-feedback-saved") !== null));
  assert.deepEqual(submitted, [
    { serverId: "server-1", payload: { sessionId: "jti_good_1", rating: "good" } },
  ]);

  // 2. Inside 15-min explicit cooldown, even clearing/abandoning dictation stays suppressed.
  nowMs += 60_000;
  await runDictation("jti_blocked_1", "wrong draft");
  fireEvent.change(textarea, { target: { value: "w" } });
  fireEvent.change(textarea, { target: { value: "" } });
  fireEvent(textarea, new window.Event("input", { bubbles: true }));
  await waitFor(() => assert.equal(textarea.value, ""));
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "15-min hard cooldown must suppress abandoned dictation");

  // 3. After 15-min cooldown expires, abandoning a dictation triggers the floating feedback overlay.
  nowMs += DICTATION_FEEDBACK_EXPLICIT_COOLDOWN_MS;
  await runDictation("jti_abandon_1", "bad transcript");
  fireEvent.change(textarea, { target: { value: "b" } });
  fireEvent.change(textarea, { target: { value: "" } });
  fireEvent(textarea, new window.Event("input", { bubbles: true }));
  await screen.findByTestId("composer-voice-dictation-feedback");

  // 4. Starting another dictation without interacting records auto-fade -> next 2 normal dictations skip, heavy edit > 0.15 triggers early once.
  nowMs += 3_000;
  await runDictation("jti_skip_1", "normal one");
  fireEvent.click(submitBtn);
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "1st normal dictation after auto-fade must be skipped");

  nowMs += 3_000;
  await runDictation("jti_priority_edit", "hello world");
  fireEvent.change(textarea, { target: { value: "completely different text" } });
  fireEvent.click(submitBtn);
  await screen.findByTestId("composer-voice-dictation-feedback");

  // Manual dismiss (✕) activates a fresh 15-min hard cooldown.
  fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-dismiss"));
  await waitFor(() => assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null));
  nowMs += DICTATION_FEEDBACK_IDLE_COOLDOWN_MS;
  await runDictation("jti_after_manual_dismiss", "still in 15 min window");
  fireEvent.click(submitBtn);
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "manual dismiss must hold full 15-min hard cooldown");
});

test("DictationFeedbackOverlay auto-dismisses after 10 s when idle, pauses on hover/focus/expand, ignores touch hover, recovers from Cancel after failure, and auto-closes 1.5 s after submit", async () => {
  vi.useFakeTimers();
  try {
    const dismissReasons: Array<VoiceDictationFeedbackDismissReason | undefined> = [];
    let shouldReject = true;
    const target = {
      serverId: "server-1",
      sessionId: "jti_timer_1",
      raw: "raw text",
      refined: "Refined text.",
      sent: "Refined text.",
      editRatio: 0,
      abandoned: false,
      reRecorded: false,
    };

    const view = render(
      <ComposerVoiceDictationNotice
        error={null}
        lowQuota={null}
        onDismissError={() => undefined}
        onDismissLowQuota={() => undefined}
        feedbackTarget={target}
        onDismissFeedback={(reason) => dismissReasons.push(reason)}
        onSubmitFeedback={async () => {
          if (shouldReject) throw new Error("network error");
        }}
      />,
      { wrapper: TestIntlProvider },
    );

    const card = screen.getByTestId("composer-voice-dictation-feedback");

    // Touch pointerEnter must NOT stick auto-dismiss paused on mobile Safari.
    fireEvent.pointerEnter(card, { pointerType: "touch" });
    act(() => {
      vi.advanceTimersByTime(DICTATION_FEEDBACK_AUTO_DISMISS_MS - 1_000);
    });
    assert.deepEqual(dismissReasons, []);

    // Mouse hover pauses the 10 s auto-dismiss timer.
    fireEvent.pointerEnter(card, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(DICTATION_FEEDBACK_AUTO_DISMISS_MS + 1_000);
    });
    assert.deepEqual(dismissReasons, [], "mouse hover must pause auto-dismiss");

    // Leaving resumes a fresh 10 s countdown; focusing a button inside also pauses it.
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    const goodBtn = screen.getByTestId("composer-voice-dictation-feedback-good");
    fireEvent.focus(goodBtn);
    act(() => {
      vi.advanceTimersByTime(DICTATION_FEEDBACK_AUTO_DISMISS_MS + 1_000);
    });
    assert.deepEqual(dismissReasons, [], "keyboard focus inside overlay must pause auto-dismiss");
    fireEvent.blur(goodBtn);

    // Expanding 👎 cancels auto-dismiss; focusing note + failed submit + Cancel must clear
    // both the failed state AND focusPaused so 10 s auto-dismiss fires cleanly afterwards.
    fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-open"));
    const noteInput = screen.getByTestId("composer-voice-dictation-feedback-note");
    fireEvent.focus(noteInput);
    fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-submit"));
    await act(async () => {
      await Promise.resolve();
    });
    assert.ok(screen.queryByTestId("composer-voice-dictation-feedback-error") !== null, "failed bad submit must surface retryable error");

    fireEvent.click(screen.getByText("Cancel"));
    assert.ok(screen.queryByTestId("composer-voice-dictation-feedback-error") === null, "Cancel must clear failed error from collapsed bar");
    act(() => {
      vi.advanceTimersByTime(DICTATION_FEEDBACK_AUTO_DISMISS_MS);
    });
    assert.deepEqual(dismissReasons, ["auto"], "10 s auto-dismiss must fire after Cancel even when note input was focused");
    view.unmount();

    // Failed 👍 shows retryable error without auto-closing; retry succeeds and closes after 1.5 s.
    dismissReasons.length = 0;
    render(
      <ComposerVoiceDictationNotice
        error={null}
        lowQuota={null}
        onDismissError={() => undefined}
        onDismissLowQuota={() => undefined}
        feedbackTarget={{ ...target, sessionId: "jti_timer_2" }}
        onDismissFeedback={(reason) => dismissReasons.push(reason)}
        onSubmitFeedback={async () => {
          if (shouldReject) throw new Error("transient error");
        }}
      />,
      { wrapper: TestIntlProvider },
    );
    fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-good"));
    await act(async () => {
      await Promise.resolve();
    });
    assert.ok(screen.queryByTestId("composer-voice-dictation-feedback-error") !== null);
    assert.deepEqual(dismissReasons, []);

    shouldReject = false;
    fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-good"));
    await act(async () => {
      await Promise.resolve();
    });
    assert.ok(screen.queryByTestId("composer-voice-dictation-feedback-saved") !== null);
    act(() => {
      vi.advanceTimersByTime(DICTATION_FEEDBACK_THANK_YOU_MS - 1);
    });
    assert.deepEqual(dismissReasons, []);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    assert.deepEqual(dismissReasons, ["submitted"]);
  } finally {
    vi.useRealTimers();
  }
});

test("lowQuota suppresses feedback without burning cooldown, and pending-thread adoption preserves a just-triggered prompt", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, sampleFlagEnabled: true, role: "member" });
  setPrivacyMode(false);
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();
  let nowMs = 20_000_000;

  const view = render(
    <HookHarness
      channelId="pending-thread:msg-root-1"
      transport={fakeTransport.transport}
      startMic={fakeMic.startMic}
      now={() => nowMs}
      onSubmitFeedback={async () => undefined}
    />,
    { wrapper: TestIntlProvider },
  );

  const btn = await screen.findByTestId("composer-voice-dictation-button");
  const submitBtn = screen.getByTestId("harness-submit");

  // 1. Low quota active during submit -> banner takes precedence and coordinator does NOT burn cooldown.
  fireEvent.click(btn);
  await waitFor(() => assert.equal(fakeTransport.connectCount, 1));
  act(() => {
    fakeTransport.emitSessionMeta({ sessionId: "jti_low_quota_1" });
    fakeTransport.emitQuota({ used: 56, limit: 60, remaining: 4, resetsAt: "2026-11-29T00:00:00Z", unit: "permits" });
    fakeTransport.emitClientPolicy({ quotaWarning: "low" });
    fakeTransport.emitReady();
    fakeTransport.emitFinal("low quota test", 1);
    fakeTransport.emitFinished();
  });
  await waitFor(() => assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "idle"));
  fireEvent.click(submitBtn);
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null);

  // Starting a fresh dictation when quota recovers must still immediately show feedback (cooldown was NOT burned).
  nowMs += 5_000;
  fireEvent.click(btn);
  await waitFor(() => assert.equal(fakeTransport.connectCount, 2));
  act(() => {
    fakeTransport.emitSessionMeta({ sessionId: "jti_pending_thread_2" });
    fakeTransport.emitQuota({ used: 10, limit: 60, remaining: 50, resetsAt: "2026-11-29T00:00:00Z", unit: "permits" });
    fakeTransport.emitClientPolicy({ quotaWarning: "none" });
    fakeTransport.emitReady();
    fakeTransport.emitFinal("first thread reply", 1);
    fakeTransport.emitFinished();
  });
  await waitFor(() => assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "idle"));
  fireEvent.click(submitBtn);
  await screen.findByTestId("composer-voice-dictation-feedback");

  // 2. True pending-thread -> durable-thread adoption (matching adoptedFromChannelId) keeps feedback visible.
  view.rerender(
    <HookHarness
      channelId="22222222-2222-4222-8222-222222222222"
      adoptedFromChannelId="pending-thread:msg-root-1"
      transport={fakeTransport.transport}
      startMic={fakeMic.startMic}
      now={() => nowMs}
      onSubmitFeedback={async () => undefined}
    />,
  );
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") !== null, "true pending-thread -> durable-thread adoption must preserve feedback");

  // 3. Switching from a pending thread to an UNRELATED existing thread (non-matching adoptedFromChannelId)
  //    MUST reset the session so neither feedback nor pending dictation leaks across threads.
  view.rerender(
    <HookHarness
      channelId="pending-thread:msg-root-2"
      adoptedFromChannelId="pending-thread:msg-root-2"
      transport={fakeTransport.transport}
      startMic={fakeMic.startMic}
      now={() => nowMs}
      onSubmitFeedback={async () => undefined}
    />,
  );
  await waitFor(() => assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null));
  nowMs += DICTATION_FEEDBACK_IDLE_COOLDOWN_MS;
  fireEvent.click(btn);
  await waitFor(() => assert.equal(fakeTransport.connectCount, 3));
  act(() => {
    fakeTransport.emitSessionMeta({ sessionId: "jti_pending_switch_3" });
    fakeTransport.emitQuota({ used: 11, limit: 60, remaining: 49, resetsAt: "2026-11-29T00:00:00Z", unit: "permits" });
    fakeTransport.emitReady();
    fakeTransport.emitFinal("thread A text", 1);
    fakeTransport.emitFinished();
  });
  await waitFor(() => assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "idle"));
  fireEvent.click(submitBtn);
  await screen.findByTestId("composer-voice-dictation-feedback");

  // Switch directly from pending-thread:msg-root-2 to existing thread B (adoptedFromChannelId is for thread B, NOT msg-root-2).
  view.rerender(
    <HookHarness
      channelId="33333333-3333-4333-8333-333333333333"
      adoptedFromChannelId="pending-thread:msg-root-other"
      transport={fakeTransport.transport}
      startMic={fakeMic.startMic}
      now={() => nowMs}
      onSubmitFeedback={async () => undefined}
    />,
  );
  await waitFor(() => assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "switching to an unrelated thread must reset dictation and clear feedback"));
});

test("Option A end-to-end UI: hold vs tap vs keyboard vs deferred lazy press send exact v2 start.mode and retain composing underline after release until final refine settles", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });

  class FakeUiV2Socket implements DictationWebSocketLike {
    readyState = 0;
    binaryType = "blob";
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    sent: Array<string | ArrayBuffer> = [];

    open() {
      this.readyState = 1;
      this.onopen?.({} as Event);
    }
    receive(payload: Record<string, unknown>) {
      this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
    }
    send(data: string | ArrayBuffer) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }

  const sockets: FakeUiV2Socket[] = [];
  const makeV2Permit = (): DictationV2Permit => ({
    permit: "hv2.k.b.s",
    url: "wss://live.holt.botiverse.build/v1/stream",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxDurationSeconds: 600,
    quota: {
      usedSeconds: 10,
      limitSeconds: 7200,
      remainingSeconds: 7190,
      resetsAt: "2026-11-27T00:00:00Z",
    },
  });

  const fakeMic = createFakeMicFactory();

  const view = render(
    <HookHarness
      channelId={CHANNEL_ID}
      requestPermit={async () => makeV2Permit()}
      createWebSocket={() => {
        const ws = new FakeUiV2Socket();
        sockets.push(ws);
        return ws;
      }}
      startMic={fakeMic.startMic}
      holdThresholdMs={200}
      stopPostRollMs={0}
    />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
  textarea.focus();

  // 1. Short pointer tap (< holdThresholdMs): WS connects on pointerdown, v2 start waits until pointerup then sends mode: "tap".
  fireEvent.pointerDown(button, { button: 0, pointerId: 21, isPrimary: true });
  await waitFor(() => assert.equal(sockets.length, 1), { interval: 5 });
  const wsTap = sockets[0]!;
  act(() => { wsTap.open(); });
  assert.equal(wsTap.sent.length, 0, "v2 start waits while gesture is pending_hold");

  fireEvent.pointerUp(button, { pointerId: 21 });
  await waitFor(() => assert.equal(wsTap.sent.length, 1), { interval: 5 });
  assert.deepEqual(JSON.parse(wsTap.sent[0] as string), {
    deck: "start",
    v: 2,
    sample_rate: 16000,
    mode: "tap",
  });
  act(() => {
    wsTap.receive({ deck: "ready" });
    wsTap.receive({ deck: "done" });
  });
  await waitFor(() => assert.equal(button.getAttribute("aria-pressed"), "false"));

  // 2. Press-and-hold (>= holdThresholdMs): WS opens on pointerdown, audio buffers before start, holdThresholdMs sends mode: "hold",
  //    and on pointerup button returns to idle immediately while composing underline stays mounted until final refine settles.
  fireEvent.pointerDown(button, { button: 0, pointerId: 22, isPrimary: true });
  await waitFor(() => assert.equal(sockets.length, 2), { interval: 5 });
  const wsHold = sockets[1]!;
  act(() => {
    wsHold.open();
    fakeMic.emitRms(0.1);
  });
  assert.equal(wsHold.sent.length, 0, "v2 start waits until holdThresholdMs fires");

  await waitFor(() => assert.equal(wsHold.sent.length, 1));
  assert.deepEqual(JSON.parse(wsHold.sent[0] as string), {
    deck: "start",
    v: 2,
    sample_rate: 16000,
    mode: "hold",
  });

  act(() => {
    wsHold.receive({ deck: "ready" });
  });
  assert.ok(wsHold.sent[1] instanceof ArrayBuffer, "pre-ready PCM buffered during hold threshold is flushed on ready");

  act(() => {
    wsHold.receive({ deck: "text", text: "呃明天开会", stable_len: 0 });
  });
  assert.equal(textarea.value, "呃明天开会");
  assert.equal(screen.getByTestId("composer-voice-dictation-provisional-underline").textContent, "呃明天开会");

  // Release button -> button immediately returns to idle (no halo), while composing underline STAYS visible!
  fireEvent.pointerUp(button, { pointerId: 22 });
  fireEvent.click(button, { detail: 1 });
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  assert.equal(
    screen.getByTestId("composer-voice-dictation-provisional-underline").textContent,
    "呃明天开会",
    "composing underline stays mounted while background refine is pending",
  );

  // Final refined snapshot settles -> text updates and underline unmounts!
  act(() => {
    wsHold.receive({ deck: "text", text: "明天开会。", stable_len: 5, refined: true });
    wsHold.receive({ deck: "done" });
  });
  assert.equal(textarea.value, "明天开会。");
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null);

  // 3. Keyboard click (`detail: 0`): sends mode: "tap" synchronously with 0ms wait.
  fireEvent.click(button, { detail: 0 });
  await waitFor(() => assert.equal(sockets.length, 3));
  const wsKey = sockets[2]!;
  act(() => { wsKey.open(); });
  assert.equal(wsKey.sent.length, 1, "keyboard activation sends v2 start synchronously without waiting");
  assert.deepEqual(JSON.parse(wsKey.sent[0] as string), {
    deck: "start",
    v: 2,
    sample_rate: 16000,
    mode: "tap",
  });
  act(() => { wsKey.receive({ deck: "done" }); });
  view.unmount();

  // 4. Pre-loaded lazy press already held past threshold (remainingHoldMs === 0) -> immediately sends mode: "hold".
  let resolveEngine!: (mod: typeof import("../voiceDictationEngine")) => void;
  __setVoiceDictationEngineLoaderForTest(() => new Promise((resolve) => { resolveEngine = resolve; }));
  try {
    render(
      <HookHarness
        channelId={CHANNEL_ID}
        requestPermit={async () => makeV2Permit()}
        createWebSocket={() => {
          const ws = new FakeUiV2Socket();
          sockets.push(ws);
          return ws;
        }}
        startMic={fakeMic.startMic}
        holdThresholdMs={30}
        stopPostRollMs={0}
      />,
      { wrapper: TestIntlProvider },
    );
    const lazyButton = await screen.findByTestId("composer-voice-dictation-button");
    fireEvent.pointerDown(lazyButton, { button: 0, pointerId: 23, isPrimary: true });
    await act(() => new Promise((resolve) => setTimeout(resolve, 45)));
    const realEngine = await import("../voiceDictationEngine");
    await act(async () => {
      resolveEngine(realEngine);
      await Promise.resolve();
    });
    await waitFor(() => assert.equal(sockets.length, 4));
    const wsLazyHold = sockets[3]!;
    act(() => { wsLazyHold.open(); });
    assert.equal(wsLazyHold.sent.length, 1, "deferred press already past threshold settles synchronously to hold");
    assert.deepEqual(JSON.parse(wsLazyHold.sent[0] as string), {
      deck: "start",
      v: 2,
      sample_rate: 16000,
      mode: "hold",
    });
    fireEvent.pointerUp(lazyButton, { pointerId: 23 });
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
  }
});

test("voice-dictation shortcut toggles tap dictation, respects repeat/IME/quota/flag gates, and updates mic aria-keyshortcuts & tooltips on rebind/clear (#triage:#708)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  publishShortcutUser(null);

  const fakeTransport = createFakeTransport({ manualFinish: true });
  const observedModes: Array<unknown> = [];
  const wrappedTransport: VoiceDictationTransport = {
    connect: (params, callbacks) => {
      observedModes.push(params.mode);
      return fakeTransport.transport.connect(params, callbacks);
    },
  };
  const fakeMic = createFakeMicFactory();
  const view = render(
    <TooltipProvider delay={0}>
      <HookHarness
        channelId={CHANNEL_ID}
        transport={wrappedTransport}
        startMic={fakeMic.startMic}
        stopPostRollMs={0}
      />
    </TooltipProvider>,
    { wrapper: TestIntlProvider },
  );

  const openTooltipContent = async (target: HTMLElement) => {
    fireEvent.pointerMove(target, { pointerType: "mouse" });
    fireEvent.mouseEnter(target);
    fireEvent.focus(target);
    let content: Element | null = null;
    await waitFor(() => {
      content = document.querySelector("[data-slot='tooltip-content']");
      assert.ok(content !== null, "tooltip content mounted");
    });
    return content!;
  };
  const closeTooltipContent = async (target: HTMLElement) => {
    fireEvent.blur(target);
    fireEvent.mouseLeave(target);
    await waitFor(() => {
      assert.ok(document.querySelector("[data-slot='tooltip-content']") === null, "tooltip closed");
    });
  };

  try {
    await act(async () => {});
    const textarea = await screen.findByTestId("harness-textarea");
    const button = screen.getByTestId("composer-voice-dictation-button");

    // Default binding is Ctrl+Shift+S on non-Apple JSDOM (`navigator.platform` is "").
    assert.equal(button.getAttribute("aria-keyshortcuts"), "Control+Shift+S");

    // Hover idle button -> idle tooltip includes KbdShortcut.
    const idleTooltip = await openTooltipContent(button);
    assert.match(idleTooltip.textContent ?? "", /Voice dictation \(click or hold\)/);
    assert.ok(idleTooltip.querySelector("kbd") !== null, "idle tooltip renders KbdShortcut caps");
    await closeTooltipContent(button);

    // IME composing ignores shortcut without preventDefault (isComposing, keyCode 229, and Process).
    for (const init of [
      { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true, isComposing: true },
      { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true, keyCode: 229 },
      { key: "Process", code: "KeyS", ctrlKey: true, shiftKey: true },
    ]) {
      const imeEvent = new KeyboardEvent("keydown", {
        ...init,
        bubbles: true,
        cancelable: true,
      });
      act(() => { textarea.dispatchEvent(imeEvent); });
      assert.equal(imeEvent.defaultPrevented, false);
    }
    assert.equal(fakeTransport.connectCount, 0);

    // Press Ctrl+Shift+S -> preventDefault & start tap dictation.
    const startEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { textarea.dispatchEvent(startEvent); });
    assert.equal(startEvent.defaultPrevented, true);
    await waitFor(() => assert.equal(fakeTransport.connectCount, 1));
    assert.equal(observedModes[0], "tap");

    act(() => {
      fakeTransport.emitReady();
      fakeTransport.emitPartial("Hello by shortcut");
    });
    assert.equal(button.getAttribute("aria-pressed"), "true");

    // Hover active button -> stop tooltip also includes KbdShortcut.
    const stopTooltip = await openTooltipContent(button);
    assert.match(stopTooltip.textContent ?? "", /Click again to stop/);
    assert.ok(stopTooltip.querySelector("kbd") !== null, "stop tooltip renders KbdShortcut caps");
    await closeTooltipContent(button);

    // Auto-repeat keydown calls preventDefault (blocking browser screenshot) without stopping.
    const repeatEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { textarea.dispatchEvent(repeatEvent); });
    assert.equal(repeatEvent.defaultPrevented, true);
    assert.equal(button.getAttribute("aria-pressed"), "true", "repeat must not double-toggle");
    assert.equal(fakeTransport.finishCount, 0);

    // Press Ctrl+Shift+S again -> stops cleanly (finish(), NOT cancel/abort).
    const stopEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { textarea.dispatchEvent(stopEvent); });
    assert.equal(stopEvent.defaultPrevented, true);
    assert.equal(button.getAttribute("aria-pressed"), "false");
    await waitFor(() => assert.equal(fakeTransport.finishCount, 1));
    assert.equal(fakeTransport.abortCount, 0, "shortcut toggle stops cleanly rather than cancelling");
    act(() => {
      fakeTransport.emitFinal("Hello by shortcut.", 1);
      fakeTransport.emitFinished();
    });

    // Rebinding to Ctrl+Shift+L updates aria-keyshortcuts and active trigger.
    act(() => {
      publishShortcutUser({ shortcutOverrides: { "voice-dictation": [{ mod: true, shift: true, key: "L" }] } });
    });
    assert.equal(button.getAttribute("aria-keyshortcuts"), "Control+Shift+L");

    const oldKeyEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { textarea.dispatchEvent(oldKeyEvent); });
    assert.equal(oldKeyEvent.defaultPrevented, false, "old default key no longer fires after rebind");
    assert.equal(fakeTransport.connectCount, 1);

    const newKeyEvent = new KeyboardEvent("keydown", {
      key: "l",
      code: "KeyL",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { textarea.dispatchEvent(newKeyEvent); });
    assert.equal(newKeyEvent.defaultPrevented, true);
    await waitFor(() => assert.equal(fakeTransport.connectCount, 2));
    act(() => {
      fakeTransport.emitReady();
    });
    // Stop second session via Esc cancel to confirm Esc still cancels.
    const abortsBeforeEsc = fakeTransport.abortCount;
    fireEvent.keyDown(textarea, { key: "Escape" });
    assert.equal(fakeTransport.abortCount, abortsBeforeEsc + 1);
    assert.equal(button.getAttribute("aria-pressed"), "false");

    // Clearing the binding removes aria-keyshortcuts and hides KbdShortcut in tooltips.
    act(() => {
      publishShortcutUser({ shortcutOverrides: { "voice-dictation": [] } });
    });
    assert.equal(button.getAttribute("aria-keyshortcuts"), null);
    const clearedTooltip = await openTooltipContent(button);
    assert.match(clearedTooltip.textContent ?? "", /Voice dictation \(click or hold\)/);
    assert.ok(clearedTooltip.querySelector("kbd") === null, "cleared binding hides KbdShortcut in tooltip");
    await closeTooltipContent(button);

    // Quota exhausted: shortcut prevents browser default but does not start a new session.
    act(() => {
      publishShortcutUser(null);
    });
    const thirdStartEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { textarea.dispatchEvent(thirdStartEvent); });
    await waitFor(() => assert.equal(fakeTransport.connectCount, 3));
    // Stopping while still in `starting` (before onReady) also stops cleanly.
    const stopWhileStarting = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { textarea.dispatchEvent(stopWhileStarting); });
    assert.equal(stopWhileStarting.defaultPrevented, true);
    assert.equal(button.getAttribute("aria-pressed"), "false");

    const fourthStartEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { textarea.dispatchEvent(fourthStartEvent); });
    await waitFor(() => assert.equal(fakeTransport.connectCount, 4));
    const futureReset = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    act(() => {
      fakeTransport.emitError({
        code: "quota_exceeded",
        quota: { used: 7200, limit: 7200, unit: "seconds", resetsAt: futureReset },
      });
    });
    assert.equal(button.getAttribute("aria-keyshortcuts"), null, "quota-exhausted disabled button clears aria-keyshortcuts");
    const quotaKeyEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { textarea.dispatchEvent(quotaKeyEvent); });
    assert.equal(quotaKeyEvent.defaultPrevented, true);
    assert.equal(fakeTransport.connectCount, 4, "quota-exhausted idle composer must not start dictation");
  } finally {
    publishShortcutUser(null);
    view.unmount();
  }

  // Flag off: real MessageInput does not intercept Ctrl+Shift+S or call preventDefault.
  resetServerFeatureFlagsForTests();
  seedStores({ flagEnabled: false, role: "member" });
  const offView = render(
    <MemoryRouter>
      <MessageInput channelId={CHANNEL_ID} channelName="#general" />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
  try {
    await act(async () => {});
    const composerTextarea = offView.container.querySelector("textarea")!;
    assert.ok(composerTextarea !== null);
    const offEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { composerTextarea.dispatchEvent(offEvent); });
    assert.equal(offEvent.defaultPrevented, false, "shortcut does not intercept when voice_dictation_v1 is off");
  } finally {
    offView.unmount();
  }

  // Deferred lazy engine load via shortcut: first press enters starting, second cancels pre-load,
  // and pressing again + resolving chunk starts tap dictation cleanly.
  resetServerFeatureFlagsForTests();
  seedStores({ flagEnabled: true, role: "member" });
  let resolveEngine!: (mod: typeof import("../voiceDictationEngine")) => void;
  __setVoiceDictationEngineLoaderForTest(() => new Promise((resolve) => { resolveEngine = resolve; }));
  const lazyTransport = createFakeTransport({ manualFinish: true });
  const lazyModes: Array<unknown> = [];
  const wrappedLazyTransport: VoiceDictationTransport = {
    connect: (params, callbacks) => {
      lazyModes.push(params.mode);
      return lazyTransport.transport.connect(params, callbacks);
    },
  };
  const lazyView = render(
    <TooltipProvider delay={0}>
      <HookHarness
        channelId={CHANNEL_ID}
        transport={wrappedLazyTransport}
        startMic={fakeMic.startMic}
        stopPostRollMs={0}
      />
    </TooltipProvider>,
    { wrapper: TestIntlProvider },
  );
  try {
    await act(async () => {});
    const lazyTextarea = await screen.findByTestId("harness-textarea");
    const lazyButton = screen.getByTestId("composer-voice-dictation-button");

    // First shortcut press before engine chunk resolves -> starting state immediately.
    const lazyStart = new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    act(() => { lazyTextarea.dispatchEvent(lazyStart); });
    assert.equal(lazyStart.defaultPrevented, true);
    assert.equal(lazyButton.getAttribute("aria-pressed"), "true");

    // Second shortcut press before engine chunk resolves -> cancels pending start cleanly.
    const lazyStop = new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    act(() => { lazyTextarea.dispatchEvent(lazyStop); });
    assert.equal(lazyStop.defaultPrevented, true);
    assert.equal(lazyButton.getAttribute("aria-pressed"), "false");

    // Third shortcut press + resolve engine chunk -> starts locked tap dictation.
    const lazyRestart = new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    act(() => { lazyTextarea.dispatchEvent(lazyRestart); });
    assert.equal(lazyButton.getAttribute("aria-pressed"), "true");

    const realEngine = await import("../voiceDictationEngine");
    await act(async () => {
      resolveEngine(realEngine);
      await Promise.resolve();
    });
    await waitFor(() => assert.equal(lazyTransport.connectCount, 1));
    assert.equal(lazyModes[0], "tap");
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
    lazyView.unmount();
  }
});

test("Settings › Keyboard shortcuts gates the voice-dictation row, customized/reset counts, Reset all preservation, and conflict checks on voice_dictation_v1 & member role (#triage:#708)", async () => {
  installFakeMicApis();
  const realMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;

  const seedShortcutUser = (
    shortcutOverrides?: Record<string, Array<{ key: string; mod?: boolean; shift?: boolean; alt?: boolean; ctrl?: boolean }>>,
  ) => {
    const user = {
      id: "user-1",
      name: "kate",
      displayName: "Kate",
      shortcutOverrides: shortcutOverrides ?? null,
    } as unknown as NonNullable<ReturnType<typeof useAuthStore.getState>["user"]>;
    useAuthStore.setState({ user });
    publishShortcutUser(user);
  };

  try {
    // 1. Flag off: row hidden, overrides excluded from counts/Reset all, no phantom conflict, Reset all preserves hidden override.
    seedStores({ flagEnabled: false, role: "member" });
    seedShortcutUser({ "voice-dictation": [{ mod: true, shift: true, key: "L" }] });
    const patched: Array<unknown> = [];
    const patchSpy = vi.spyOn(api, "patch").mockImplementation(async (_url, body) => {
      patched.push(body);
      return { data: body } as Awaited<ReturnType<typeof api.patch>>;
    });

    const offView = render(
      <MemoryRouter>
        <TestIntlProvider>
          <ShortcutSettingsEntry />
          <ShortcutHelpList editable />
        </TestIntlProvider>
      </MemoryRouter>,
    );
    await act(async () => {});
    assert.equal(screen.getByTestId("keyboard-shortcuts-settings-changed").textContent, "None changed");
    assert.ok(screen.queryByText("Voice dictation") === null, "row hidden when flag is off");
    assert.equal((screen.getByTestId("keyboard-shortcuts-reset-all") as HTMLButtonElement).disabled, true);

    const searchBindingOff = offView.container.querySelector("[data-shortcut-row='search'] button") as HTMLButtonElement;
    assert.ok(searchBindingOff);
    fireEvent.click(searchBindingOff);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => assert.equal(patched.length, 1));
    assert.ok(screen.queryByTestId("shortcut-conflict-notice") === null, "hidden voice-dictation must not trigger a conflict banner");

    fireEvent.click(screen.getByTestId("keyboard-shortcuts-reset-all"));
    fireEvent.click(await screen.findByTestId("shortcut-reset-all-confirm"));
    await waitFor(() => assert.equal(patched.length, 2));
    assert.deepEqual(
      (patched[1] as { shortcutOverrides?: Record<string, unknown> }).shortcutOverrides,
      { "voice-dictation": [{ mod: true, shift: true, key: "L" }] },
      "Reset all on a flag-off server must preserve hidden voice-dictation override",
    );
    patchSpy.mockRestore();
    offView.unmount();

    // 2. Guest role with flag on also hides the row and excludes overrides.
    resetServerFeatureFlagsForTests();
    seedStores({ flagEnabled: true, role: "guest" });
    seedShortcutUser({ "voice-dictation": [{ mod: true, shift: true, key: "L" }] });
    const guestView = render(
      <MemoryRouter>
        <TestIntlProvider>
          <ShortcutSettingsEntry />
          <ShortcutHelpList editable />
        </TestIntlProvider>
      </MemoryRouter>,
    );
    await act(async () => {});
    assert.equal(screen.getByTestId("keyboard-shortcuts-settings-changed").textContent, "None changed");
    assert.ok(screen.queryByText("Voice dictation") === null, "row hidden for guest even when flag is on");
    assert.equal((screen.getByTestId("keyboard-shortcuts-reset-all") as HTMLButtonElement).disabled, true);
    guestView.unmount();

    // 3. Flag on + member: shows EN & ZH copy, counts overrides, and detects conflict on Ctrl+Shift+S.
    resetServerFeatureFlagsForTests();
    seedStores({ flagEnabled: true, role: "member" });
    seedShortcutUser({ "voice-dictation": [{ mod: true, shift: true, key: "L" }] });
    const enView = render(
      <MemoryRouter>
        <TestIntlProvider locale="en">
          <ShortcutSettingsEntry />
          <ShortcutHelpList editable />
        </TestIntlProvider>
      </MemoryRouter>,
    );
    await act(async () => {});
    assert.equal(screen.getByTestId("keyboard-shortcuts-settings-changed").textContent, "1 changed");
    assert.ok(screen.getByText("Voice dictation"));
    assert.ok(screen.getByText("In a message or comment box; press again to stop"));
    assert.equal((screen.getByTestId("keyboard-shortcuts-reset-all") as HTMLButtonElement).disabled, false);

    act(() => {
      seedShortcutUser(undefined);
    });
    const searchBindingOn = enView.container.querySelector("[data-shortcut-row='search'] button") as HTMLButtonElement;
    assert.ok(searchBindingOn);
    fireEvent.click(searchBindingOn);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    const banner = await screen.findByTestId("shortcut-conflict-notice");
    assert.match(banner.textContent ?? "", /Voice dictation/);
    enView.unmount();

    const zhView = render(
      <MemoryRouter>
        <TestIntlProvider locale="zh-cn">
          <ShortcutHelpList editable />
        </TestIntlProvider>
      </MemoryRouter>,
    );
    await act(async () => {});
    assert.ok(screen.getByText("语音输入"));
    assert.ok(screen.getByText("在消息框或评论框里，再按一次结束"));
    zhView.unmount();
  } finally {
    window.matchMedia = realMatchMedia;
    publishShortcutUser(null);
    vi.restoreAllMocks();
  }
});

test("low-quota banner follows server clientPolicy.quotaWarning, suppresses fail-open degraded 'none', escalates low->critical, and resets across quota days (#raft-feature-flag:#36)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  render(
    <HookHarness channelId={CHANNEL_ID} transport={fakeTransport.transport} startMic={fakeMic.startMic} />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(button);
  await waitFor(() => assert.equal(fakeTransport.connectCount, 1));

  // Degraded fail-open snapshot (used: 0, remaining: 180) with server quotaWarning: "none" stays hidden.
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitQuota({ used: 0, limit: 7200, remaining: 180, resetsAt: "2026-11-30T00:00:00Z", unit: "seconds" });
    fakeTransport.emitClientPolicy({ quotaWarning: "none" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  // Server "low" shows the banner; dismissing hides it while still "low" on the same day.
  await act(async () => {
    fakeTransport.emitQuota({ used: 6800, limit: 7200, remaining: 400, resetsAt: "2026-11-30T00:00:00Z", unit: "seconds" });
    fakeTransport.emitClientPolicy({ quotaWarning: "low" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dictation notice" }));
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  await act(async () => {
    fakeTransport.emitQuota({ used: 6900, limit: 7200, remaining: 300, resetsAt: "2026-11-30T00:00:00Z", unit: "seconds" });
    fakeTransport.emitClientPolicy({ quotaWarning: "low" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null, "dismissed low warning stays hidden while still low on same day");

  // Escalating to server "critical" re-shows the banner; dismissing stays hidden at equal remaining and re-shows on lower remaining.
  await act(async () => {
    fakeTransport.emitQuota({ used: 7110, limit: 7200, remaining: 90, resetsAt: "2026-11-30T00:00:00Z", unit: "seconds" });
    fakeTransport.emitClientPolicy({ quotaWarning: "critical" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dictation notice" }));
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  await act(async () => {
    fakeTransport.emitQuota({ used: 7110, limit: 7200, remaining: 90, resetsAt: "2026-11-30T00:00:00Z", unit: "seconds" });
    fakeTransport.emitClientPolicy({ quotaWarning: "critical" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null, "dismissed critical warning stays hidden at equal remaining");

  await act(async () => {
    fakeTransport.emitQuota({ used: 7150, limit: 7200, remaining: 50, resetsAt: "2026-11-30T00:00:00Z", unit: "seconds" });
    fakeTransport.emitClientPolicy({ quotaWarning: "critical" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null, "critical warning re-shows when remaining drops");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dictation notice" }));
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  // Switching unit (permits <-> seconds) re-shows warning instead of comparing raw counts across units (90 s > 3 permits).
  await act(async () => {
    fakeTransport.emitQuota({ used: 237, limit: 240, remaining: 3, resetsAt: "2026-11-30T00:00:00Z", unit: "permits" });
    fakeTransport.emitClientPolicy({ quotaWarning: "critical" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dictation notice" }));
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  await act(async () => {
    fakeTransport.emitQuota({ used: 7110, limit: 7200, remaining: 90, resetsAt: "2026-11-30T00:00:00Z", unit: "seconds" });
    fakeTransport.emitClientPolicy({ quotaWarning: "critical" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null, "switching from 3 permits to 90 seconds must not be suppressed by raw count comparison");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dictation notice" }));
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  // Switching server isolates dismissal per serverId even when resetsAt is the same UTC midnight.
  await act(async () => {
    useServerStore.setState({
      current: { id: "server-2", name: "Server 2", slug: "server-2", ownerId: "user-1", role: "member", plan: "free" },
    } as never);
  });
  const server2Button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(server2Button);
  await waitFor(() => assert.equal(fakeTransport.connectCount, 2));
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitQuota({ used: 6800, limit: 7200, remaining: 400, resetsAt: "2026-11-30T00:00:00Z", unit: "seconds" });
    fakeTransport.emitClientPolicy({ quotaWarning: "low" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null, "dismissal on server-1 must not suppress server-2");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dictation notice" }));
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  // New quota day (different resetsAt) clears prior dismissal cleanly even for "low".
  await act(async () => {
    fakeTransport.emitQuota({ used: 6700, limit: 7200, remaining: 500, resetsAt: "2026-12-01T00:00:00Z", unit: "seconds" });
    fakeTransport.emitClientPolicy({ quotaWarning: "low" });
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null);
});

test("idle prewarm runs mic prewarm after sync runtime bind, survives in-flight load upgrades, avoids multi-composer key collisions, and triggers on mic hover (#wg-live:#38)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const realEngine = await import("../voiceDictationEngine");

  try {
    // 1. Engine already loaded before host mounts (e.g. via `deferredModule` startup prefetch):
    //    host binds `runtime` synchronously in constructor, yet `prewarm(true)` must STILL invoke `prewarmVoiceDictationMic`.
    {
      let loadCalls = 0;
      let prewarmMicCalls = 0;
      let prewarmOpusCalls = 0;
      const fakeEngine: typeof realEngine = {
        ...realEngine,
        prewarmVoiceDictationMic: async () => { prewarmMicCalls += 1; },
        prewarmVoiceDictationOpus: async () => { prewarmOpusCalls += 1; },
      };
      __setVoiceDictationEngineLoaderForTest(async () => {
        loadCalls += 1;
        return fakeEngine;
      });

      // Warm the shared loader first via a host that does not prewarm mic.
      const primer = createLazyVoiceDictationHost({});
      primer.prewarm(false);
      await waitFor(() => {
        assert.equal(loadCalls, 1);
      });
      await Promise.resolve();
      assert.equal(prewarmMicCalls, 0);
      assert.equal(prewarmOpusCalls, 1, "prewarm(false) still probes WebCodecs Opus support");
      primer.dispose();

      // New host sees the already-loaded module synchronously in constructor, then prewarm(true) warms the mic.
      const second = createLazyVoiceDictationHost({});
      second.prewarm(true);
      assert.equal(loadCalls, 1, "reuses the already-loaded shared module without refetching");
      assert.equal(prewarmMicCalls, 1, "prewarm(true) must still call prewarmVoiceDictationMic when runtime was already bound");
      second.dispose();
    }

    // 2. `prewarm(true)` arriving while `prewarm(false)` is already in-flight must still warm mic when the module resolves.
    {
      let prewarmMicCalls = 0;
      let resolveEngine!: (mod: typeof realEngine) => void;
      __setVoiceDictationEngineLoaderForTest(() => new Promise((resolve) => { resolveEngine = resolve; }));

      const host = createLazyVoiceDictationHost({});
      host.prewarm(false);
      host.prewarm(true);
      resolveEngine({
        ...realEngine,
        prewarmVoiceDictationMic: async () => { prewarmMicCalls += 1; },
      });
      await waitFor(() => {
        assert.equal(prewarmMicCalls, 1, "upgrading an in-flight load to prewarmMic=true must not be dropped");
      });
      host.dispose();
    }

    // 3. Two composers sharing `channelId` mounted while first-screen gate is armed:
    //    unmounting the second must NOT overwrite/cancel the first composer's idle prewarm.
    {
      __resetDeferredUiForTest();
      armFirstScreenGate();
      let loadCalls = 0;
      let prewarmMicCalls = 0;
      __setVoiceDictationEngineLoaderForTest(async () => {
        loadCalls += 1;
        return {
          ...realEngine,
          prewarmVoiceDictationMic: async () => { prewarmMicCalls += 1; },
        };
      });

      const first = render(<HookHarness channelId={CHANNEL_ID} />, { wrapper: TestIntlProvider });
      const second = render(<HookHarness channelId={CHANNEL_ID} />, { wrapper: TestIntlProvider });
      assert.equal(loadCalls, 0, "prewarm stays deferred while first-screen gate is armed");
      second.unmount();

      openFirstScreenGate();
      await waitFor(() => {
        assert.equal(loadCalls, 1);
        assert.equal(prewarmMicCalls, 1);
      });
      first.unmount();
    }

    // 4. Hovering the mic button (`pointerEnter`) starts prewarm even while the first-screen gate is still armed.
    {
      __resetDeferredUiForTest();
      armFirstScreenGate();
      let loadCalls = 0;
      let prewarmMicCalls = 0;
      __setVoiceDictationEngineLoaderForTest(async () => {
        loadCalls += 1;
        return {
          ...realEngine,
          prewarmVoiceDictationMic: async () => { prewarmMicCalls += 1; },
        };
      });

      render(<HookHarness channelId={CHANNEL_ID} />, { wrapper: TestIntlProvider });
      const button = await screen.findByTestId("composer-voice-dictation-button");
      assert.equal(loadCalls, 0, "stays unloaded before first screen or pointer hover");
      fireEvent.pointerEnter(button);
      await waitFor(() => {
        assert.equal(loadCalls, 1);
        assert.equal(prewarmMicCalls, 1);
      });
    }
  } finally {
    __resetDeferredUiForTest();
    __setVoiceDictationEngineLoaderForTest(null);
  }
});

test("weak-network HTTP fallback UX renders State A (no buttons / no close) and State B (ghost Discard first, primary Retry second + Transcribing…, no × close), supports online auto-retry, and discards on channel switch / submit", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeMic = createFakeMicFactory();

  let fetchCall = 0;
  let resolveSlowFetch!: (res: Response) => void;
  const makeHttpPermit = (): DictationV2Permit => ({
    permit: "hv2_http_ui_1",
    sessionId: "jti_http_ui_00001",
    traceId: "cccccccccccccccccccccccccccccccc",
    url: "https://live.holt.test/v1/dictate",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxDurationSeconds: 600,
    quota: {
      usedSeconds: 10,
      limitSeconds: 7200,
      remainingSeconds: 7190,
      resetsAt: "2026-12-02T00:00:00Z",
    },
    clientPolicy: { httpFallback: true, audioCodecs: ["pcm16"], stopPostRollMs: 0 },
  });

  const view = render(
    <HookHarness
      channelId={CHANNEL_ID}
      startMic={fakeMic.startMic}
      httpFallback
      opusEnv={null}
      stopPostRollMs={0}
      slowFallbackDelayMs={25}
      requestPermit={async (params) => {
        if (params.mode === "ws") throw new TypeError("offline");
        return makeHttpPermit();
      }}
      fetch={async () => {
        fetchCall += 1;
        if (fetchCall === 1) {
          return new Promise<Response>((resolve) => { resolveSlowFetch = resolve; });
        }
        if (fetchCall === 2) {
          return new Promise<Response>((resolve) => { resolveSlowFetch = resolve; });
        }
        return new Response(JSON.stringify({
          text: "Recovered online!",
          duration_ms: 12_000,
          refined: true,
          session_id: "jti_http_ui_00001",
        }), { status: 200 });
      }}
    />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
  textarea.focus();

  // Start recording offline, emit 12 chunks (~1.2 s), then stop.
  fireEvent.click(button);
  await waitFor(() => assert.equal(button.getAttribute("aria-pressed"), "true"));
  act(() => {
    for (let i = 0; i < 12; i += 1) fakeMic.emitRms(0.08);
  });
  fireEvent.click(button);

  // State A: appears after slowFallbackDelayMs with NO buttons and NO close (×) button.
  const uploadingBanner = await screen.findByTestId("composer-voice-dictation-fallback-uploading");
  assert.match(uploadingBanner.textContent ?? "", /Slow connection\. Still transcribing…/);
  assert.equal(uploadingBanner.querySelectorAll("button").length, 0, "State A must have no buttons and no × close");

  // Auto attempt fails -> State B warning banner appears with ghost Discard FIRST, primary Retry SECOND, NO × close.
  act(() => {
    resolveSlowFetch(new Response(JSON.stringify({ error: { code: "E_UPSTREAM" } }), { status: 503 }));
  });
  const retryBanner = await screen.findByTestId("composer-voice-dictation-fallback-retry");
  assert.match(retryBanner.textContent ?? "", /Your recording \(2 s\) wasn't transcribed: the connection dropped\. You can retry for 3 minutes\./);
  const buttons = Array.from(retryBanner.querySelectorAll("button"));
  assert.equal(buttons.length, 2, "State B must have Discard + Retry only (no × close)");
  assert.equal(buttons[0]?.getAttribute("data-testid"), "composer-voice-dictation-fallback-discard");
  assert.equal(buttons[0]?.textContent?.trim(), "Discard");
  assert.equal(buttons[1]?.getAttribute("data-testid"), "composer-voice-dictation-fallback-retry-button");
  assert.equal(buttons[1]?.textContent?.trim(), "Retry");

  // Clicking Retry enters loading/disabled state with "Transcribing…".
  fireEvent.click(buttons[1]!);
  await waitFor(() => {
    const retryBtn = screen.getByTestId("composer-voice-dictation-fallback-retry-button") as HTMLButtonElement;
    assert.equal(retryBtn.disabled, true);
    assert.match(retryBtn.textContent ?? "", /Transcribing…/);
  });

  // Manual retry fails again -> stays in State B; then window "online" event triggers automatic network_back retry & succeeds!
  act(() => {
    resolveSlowFetch(new Response(JSON.stringify({ error: { code: "E_UPSTREAM" } }), { status: 503 }));
  });
  await waitFor(() => {
    const retryBtn = screen.getByTestId("composer-voice-dictation-fallback-retry-button") as HTMLButtonElement;
    assert.equal(retryBtn.disabled, false);
    assert.equal(retryBtn.textContent?.trim(), "Retry");
  });

  act(() => {
    window.dispatchEvent(new window.Event("online"));
  });
  await waitFor(() => {
    assert.equal(textarea.value, "Recovered online!");
    assert.ok(screen.queryByTestId("composer-voice-dictation-fallback-retry") === null);
  });

  // Channel switch immediately discards State B banner!
  fetchCall = 0;
  fireEvent.click(button);
  await waitFor(() => assert.equal(button.getAttribute("aria-pressed"), "true"));
  act(() => { fakeMic.emitRms(0.08); });
  fireEvent.click(button);
  await screen.findByTestId("composer-voice-dictation-fallback-uploading");
  act(() => {
    resolveSlowFetch(new Response(JSON.stringify({ error: { code: "E_UPSTREAM" } }), { status: 503 }));
  });
  await screen.findByTestId("composer-voice-dictation-fallback-retry");

  view.rerender(
    <TestIntlProvider>
      <HookHarness
        channelId={OTHER_CHANNEL_ID}
        startMic={fakeMic.startMic}
        httpFallback
        opusEnv={null}
        stopPostRollMs={0}
        slowFallbackDelayMs={25}
      />
    </TestIntlProvider>,
  );
  await waitFor(() => {
    assert.ok(screen.queryByTestId("composer-voice-dictation-fallback-retry") === null);
  });
});

// ---------------------------------------------------------------------------
// Settings › Voice dictation tab & preferred microphone UI (#wg-live:#48 Part A)
// ---------------------------------------------------------------------------

function createMicSettingsMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key: string) { return data.get(key) ?? null; },
    key(index: number) { return [...data.keys()][index] ?? null; },
    removeItem(key: string) { data.delete(key); },
    setItem(key: string, value: string) { data.set(key, value); },
  };
}

function createFakeSettingsMediaDevices(initial: AudioInputDeviceLike[]) {
  let devices = [...initial];
  let enumerateCalls = 0;
  let getUserMediaCalls = 0;
  let stoppedTracks = 0;
  let failGetUserMedia: Error | null = null;
  let onGrantDevices: AudioInputDeviceLike[] | null = null;
  const listeners = new Set<EventListenerOrEventListenerObject>();

  const mediaDevices: MediaDevicesLike = {
    enumerateDevices: async () => {
      enumerateCalls += 1;
      return [...devices];
    },
    getUserMedia: async () => {
      getUserMediaCalls += 1;
      if (failGetUserMedia) throw failGetUserMedia;
      if (onGrantDevices) devices = [...onGrantDevices];
      return {
        getTracks: () => [{ stop: () => { stoppedTracks += 1; } } as MediaStreamTrack],
      } as unknown as MediaStream;
    },
    addEventListener: (type, listener) => {
      if (type === "devicechange") listeners.add(listener);
    },
    removeEventListener: (type, listener) => {
      if (type === "devicechange") listeners.delete(listener);
    },
  };

  return {
    mediaDevices,
    get enumerateCalls() { return enumerateCalls; },
    get getUserMediaCalls() { return getUserMediaCalls; },
    get stoppedTracks() { return stoppedTracks; },
    setFailGetUserMedia(error: Error | null) { failGetUserMedia = error; },
    setOnGrantDevices(next: AudioInputDeviceLike[]) { onGrantDevices = next; },
    emitDeviceChange(next: AudioInputDeviceLike[]) {
      devices = [...next];
      for (const listener of listeners) {
        if (typeof listener === "function") listener(new Event("devicechange"));
        else listener.handleEvent(new Event("devicechange"));
      }
    },
  };
}

function wrapVoiceSettings(children: ReactNode, locale: "en" | "zh-CN" = "zh-CN") {
  const messages = locale === "zh-CN" ? zhCn : en;
  return (
    <IntlProvider locale={locale} messages={messages}>
      <MemoryRouter initialEntries={["/s/acme/settings/voice-dictation"]}>
        {children}
      </MemoryRouter>
    </IntlProvider>
  );
}

function seedVoiceSettingsServer(role: "owner" | "admin" | "member" | "guest", flag: boolean | "loading") {
  const settingsServerId = "srv-voice-settings-test";
  resetServerFeatureFlagsForTests();
  useServerStore.setState({
    servers: [{ id: settingsServerId, slug: "acme", name: "Acme", role }],
    current: { id: settingsServerId, slug: "acme", name: "Acme", role },
    members: [],
    loading: false,
  } as never);
  if (flag !== "loading") {
    resolveServerFeatureFlagsForTests(settingsServerId);
    setServerFeatureFlagForTests(settingsServerId, VOICE_DICTATION_FEATURE_FLAG_KEY, flag);
  }
}

test("Settings › Voice dictation enforces pre-permission restraint, stops probe tracks, persists selection, and keeps desktop mute hidden (#wg-live:#48)", async () => {
  const storage = createMicSettingsMemoryStorage();
  const fake = createFakeSettingsMediaDevices([
    { kind: "audioinput", deviceId: "", groupId: "", label: "" },
  ]);
  fake.setOnGrantDevices([
    { kind: "audioinput", deviceId: "default", groupId: "g1", label: "Default - MacBook Pro 麦克风" },
    { kind: "audioinput", deviceId: "mic-builtin", groupId: "g1", label: "MacBook Pro 麦克风" },
    { kind: "audioinput", deviceId: "mic-yeti", groupId: "g2", label: "Blue Yeti Nano" },
  ]);

  let beginMuteCalls = 0;
  (window as unknown as Record<string, unknown>).raftDesktop = {
    platform: "darwin",
    dictationAudio: {
      available: async () => true,
      beginMute: async () => { beginMuteCalls += 1; return { token: "t1" }; },
      endMute: async () => {},
    },
  };

  try {
    render(wrapVoiceSettings(<VoiceDictationTabContent mediaDevices={fake.mediaDevices} storage={storage} />, "zh-CN"));

    await waitFor(() => {
      assert.equal(fake.enumerateCalls, 1);
    });
    assert.equal(fake.getUserMediaCalls, 0, "must NEVER auto-call getUserMedia on mount");
    assert.equal(beginMuteCalls, 0, "must NEVER invoke desktop dictationAudio.beginMute");
    assert.ok(screen.queryByTestId("voice-dictation-mic-status") === null, "no redundant pre-grant system-default badge");
    assert.match(screen.getByTestId("voice-dictation-mic-pregrant-hint").textContent ?? "", /正在使用系统默认麦克风/);
    assert.equal(screen.getByTestId("voice-dictation-check-mics-button").textContent, "检测麦克风");
    assert.ok(screen.queryByTestId("voice-dictation-mic-select") === null);
    assert.ok(screen.queryByRole("switch") === null, "desktop system-audio mute toggle must remain hidden");
    assert.equal(screen.getByTestId("voice-dictation-settings-section").children.length, 1);
    // "本机" section header omits repeated sidebar Mic icon.
    const sectionHeaderRow = screen.getByText("本机").closest("div");
    assert.equal(sectionHeaderRow?.querySelectorAll("svg").length ?? 0, 0);

    fireEvent.click(screen.getByTestId("voice-dictation-check-mics-button"));
    await waitFor(() => {
      assert.ok(screen.getByTestId("voice-dictation-mic-select"));
    });
    assert.equal(fake.getUserMediaCalls, 1);
    assert.equal(fake.stoppedTracks, 1);
    assert.ok(screen.queryByTestId("voice-dictation-check-mics-button") === null);

    const selectOption = (option: HTMLElement) => {
      fireEvent.pointerDown(option, { button: 0, pointerType: "mouse" });
      fireEvent.mouseDown(option, { button: 0 });
      fireEvent.pointerUp(option, { button: 0, pointerType: "mouse" });
      fireEvent.mouseUp(option, { button: 0 });
      fireEvent.click(option, { button: 0 });
    };
    fireEvent.click(screen.getByTestId("voice-dictation-mic-select"));
    const options = await screen.findAllByRole("option");
    assert.deepEqual(
      options.map((opt) => opt.textContent?.trim()),
      ["跟随系统", "MacBook Pro 麦克风", "Blue Yeti Nano"],
    );
    selectOption(options[2]);
    await waitFor(() => {
      assert.deepEqual(readPreferredVoiceDictationMic(storage), {
        deviceId: "mic-yeti",
        groupId: "g2",
        label: "Blue Yeti Nano",
      });
    });

    fireEvent.click(screen.getByTestId("voice-dictation-mic-select"));
    const reopenedOptions = await screen.findAllByRole("option");
    selectOption(reopenedOptions[0]);
    await waitFor(() => {
      assert.equal(readPreferredVoiceDictationMic(storage), null);
    });
  } finally {
    delete (window as unknown as Record<string, unknown>).raftDesktop;
  }
});

test("Settings › Voice dictation manual probe denied shows a clear inline warning (#wg-live:#48)", async () => {
  const storage = createMicSettingsMemoryStorage();
  const fake = createFakeSettingsMediaDevices([
    { kind: "audioinput", deviceId: "", groupId: "", label: "" },
  ]);
  const denied = new Error("Permission denied");
  denied.name = "NotAllowedError";
  fake.setFailGetUserMedia(denied);

  render(wrapVoiceSettings(<ThisDeviceVoiceDictationCard mediaDevices={fake.mediaDevices} storage={storage} />, "en"));
  await waitFor(() => assert.equal(fake.enumerateCalls, 1));

  fireEvent.click(screen.getByTestId("voice-dictation-check-mics-button"));
  const banner = await screen.findByTestId("voice-dictation-mic-probe-error");
  assert.match(banner.textContent ?? "", /can't use your microphone/i);
  assert.ok(screen.queryByTestId("voice-dictation-mic-select") === null);
});

test("Settings › Voice dictation preserves unplugged preferred mic, recovers on devicechange, and allows switching to system default (#wg-live:#48)", async () => {
  const storage = createMicSettingsMemoryStorage();
  writePreferredVoiceDictationMic(
    { deviceId: "mic-yeti", groupId: "g-yeti", label: "Blue Yeti Nano" },
    storage,
  );

  const fake = createFakeSettingsMediaDevices([
    { kind: "audioinput", deviceId: "mic-builtin", groupId: "g-in", label: "MacBook Pro 麦克风" },
  ]);

  render(wrapVoiceSettings(<ThisDeviceVoiceDictationCard mediaDevices={fake.mediaDevices} storage={storage} />, "zh-CN"));

  const hint = await screen.findByTestId("voice-dictation-mic-unavailable-hint");
  assert.match(hint.textContent ?? "", /Blue Yeti Nano/);
  assert.deepEqual(readPreferredVoiceDictationMic(storage), {
    deviceId: "mic-yeti",
    groupId: "g-yeti",
    label: "Blue Yeti Nano",
  }, "unplugged saved preference must NOT be erased");

  fake.emitDeviceChange([
    { kind: "audioinput", deviceId: "mic-builtin", groupId: "g-in", label: "MacBook Pro 麦克风" },
    { kind: "audioinput", deviceId: "mic-yeti-rotated", groupId: "g-yeti", label: "Blue Yeti Nano" },
  ]);

  await waitFor(() => {
    assert.ok(screen.queryByTestId("voice-dictation-mic-unavailable-hint") === null);
  });
  assert.deepEqual(readPreferredVoiceDictationMic(storage), {
    deviceId: "mic-yeti-rotated",
    groupId: "g-yeti",
    label: "Blue Yeti Nano",
  });

  fake.emitDeviceChange([
    { kind: "audioinput", deviceId: "mic-builtin", groupId: "g-in", label: "MacBook Pro 麦克风" },
  ]);
  const resetBtn = await screen.findByTestId("voice-dictation-use-system-default-button");
  assert.equal(resetBtn.textContent, "改用系统默认");
  fireEvent.click(resetBtn);
  await waitFor(() => {
    assert.ok(screen.queryByTestId("voice-dictation-mic-unavailable-hint") === null);
  });
  assert.equal(readPreferredVoiceDictationMic(storage), null);
  cleanup();

  // Verify English unplugged preferred mic banner & "Use system default" action label parity.
  writePreferredVoiceDictationMic(
    { deviceId: "mic-yeti", groupId: "g-yeti", label: "Blue Yeti Nano" },
    storage,
  );
  render(wrapVoiceSettings(<ThisDeviceVoiceDictationCard mediaDevices={fake.mediaDevices} storage={storage} />, "en"));
  const enHint = await screen.findByTestId("voice-dictation-mic-unavailable-hint");
  assert.match(
    enHint.textContent ?? "",
    /Blue Yeti Nano.*isn't available right now\. Voice dictation will use your system default microphone until it's reconnected\./,
  );
  assert.equal(screen.getByTestId("voice-dictation-use-system-default-button").textContent, "Use system default");
});

test("Settings sidebar and SettingsPanel gate Voice dictation tab strictly on voice_dictation_v1 and non-guest role (#wg-live:#48)", () => {
  seedVoiceSettingsServer("member", true);
  const personalIds = (voiceDictationEnabled: boolean, currentRole: "member" | "guest") => {
    const { result, unmount } = renderHook(() => useSidebarRoute(
      false,
      {
        formatMessage: ({ id }: { id: string }) => id,
        navigate: () => {},
        location: { pathname: "/s/acme/settings/account" },
        raftBenchEnabled: false,
        labsUiEnabled: false,
        voiceDictationEnabled,
        imBridgesEnabled: false,
      } as never,
      { currentRole, canViewBillingSettings: false, canViewAdministrationSettings: false } as never,
      { openComputerId: null } as never,
    ));
    const personal = result.current.settingsSidebarGroups[0].items.map((item) => item.id);
    unmount();
    return personal;
  };

  assert.deepEqual(personalIds(true, "member"), [
    "account",
    "language-region",
    "appearance",
    "notifications",
    "voice-dictation",
  ]);
  assert.deepEqual(personalIds(false, "member"), [
    "account",
    "language-region",
    "appearance",
    "notifications",
  ]);
  assert.deepEqual(personalIds(true, "guest"), [
    "account",
    "language-region",
    "appearance",
    "notifications",
  ]);

  // Flag on for member -> renders Voice dictation tab
  render(wrapVoiceSettings(<SettingsPanel tab="voice-dictation" />, "en"));
  assert.equal(screen.getByTestId("settings-panel-header").getAttribute("data-slock-settings-tab"), "voice-dictation");
  assert.ok(screen.getByTestId("voice-dictation-settings-section"));
  cleanup();

  // Flag loading for member -> waits on voice-dictation without flashing Account
  seedVoiceSettingsServer("member", "loading");
  render(wrapVoiceSettings(<SettingsPanel tab="voice-dictation" />, "en"));
  assert.equal(screen.getByTestId("settings-panel-header").getAttribute("data-slock-settings-tab"), "voice-dictation");
  assert.ok(screen.getByTestId("settings-tab-pending"));
  assert.ok(screen.queryByTestId("voice-dictation-settings-section") === null);
  cleanup();

  // Flag off -> falls back safely to Account
  seedVoiceSettingsServer("member", false);
  render(wrapVoiceSettings(<SettingsPanel tab="voice-dictation" />, "en"));
  assert.equal(screen.getByTestId("settings-panel-header").getAttribute("data-slock-settings-tab"), "account");
  assert.ok(screen.queryByTestId("voice-dictation-settings-section") === null);
  cleanup();

  // Guest even with flag on -> falls back safely to Account
  seedVoiceSettingsServer("guest", true);
  render(wrapVoiceSettings(<SettingsPanel tab="voice-dictation" />, "en"));
  assert.equal(screen.getByTestId("settings-panel-header").getAttribute("data-slock-settings-tab"), "account");
  assert.ok(screen.queryByTestId("voice-dictation-settings-section") === null);
});

test("ComposerVoiceDictationNotice and DeferredComposerVoiceDictationNotice render and dismiss preferred-mic fallback info banner (#wg-live:#48)", () => {
  let dismissed = 0;
  render(wrapVoiceSettings(
    <DeferredComposerVoiceDictationNotice
      error={null}
      infoNotice={{ kind: "mic_fallback_to_default" }}
      lowQuota={null}
      onDismissError={() => {}}
      onDismissInfoNotice={() => { dismissed += 1; }}
      onDismissLowQuota={() => {}}
    />,
    "zh-CN",
  ));
  const banner = screen.getByTestId("composer-voice-dictation-info");
  assert.match(banner.textContent ?? "", /首选麦克风不可用，已切回系统默认麦克风/);
  fireEvent.click(screen.getByRole("button", { name: zhCn["message.composer.dictation.dismissNotice"] }));
  assert.equal(dismissed, 1);
  cleanup();

  render(wrapVoiceSettings(
    <ComposerVoiceDictationNotice
      error={null}
      infoNotice={{ kind: "mic_fallback_to_default" }}
      lowQuota={null}
      onDismissError={() => {}}
      onDismissInfoNotice={() => {}}
      onDismissLowQuota={() => {}}
    />,
    "en",
  ));
  assert.match(
    screen.getByTestId("composer-voice-dictation-info").textContent ?? "",
    /Preferred microphone unavailable\. Switched to system default\./,
  );
});

test("dead-mic detection stops an all-zero input stream with a dismissible warning banner and auto-dismisses on next start (#wg-live:#46)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  const view = render(
    <TestIntlProvider locale="zh-cn">
      <HookHarness
        channelId={CHANNEL_ID}
        transport={fakeTransport.transport}
        startMic={fakeMic.startMic}
        deadMicSilenceMs={40}
      />
    </TestIntlProvider>,
  );

  const controls = await screen.findByTestId("composer-voice-dictation-controls");
  const button = await screen.findByTestId("composer-voice-dictation-button");

  fireEvent.click(button);
  await waitFor(() => assert.equal(controls.getAttribute("data-dictation-phase"), "listening"));
  act(() => {
    fakeTransport.emitReady();
    fakeMic.emitRms(0);
  });

  const zhBanner = await screen.findByTestId("composer-voice-dictation-error");
  assert.match(
    zhBanner.textContent ?? "",
    /没有收到声音，听写已停止。请检查麦克风是否静音，或换一个输入设备。/,
  );
  assert.equal(controls.getAttribute("data-dictation-phase"), "error");
  assert.equal(button.getAttribute("aria-pressed"), "false");

  // Dismissible via the banner close button (×).
  const closeButton = zhBanner.querySelector("button");
  assert.ok(closeButton !== null, "mic_silent warning banner must have a dismiss button");
  fireEvent.click(closeButton);
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);

  // Switch to English, trigger dead-mic again, and verify starting a new session auto-dismisses it.
  view.rerender(
    <TestIntlProvider locale="en">
      <HookHarness
        channelId={CHANNEL_ID}
        transport={fakeTransport.transport}
        startMic={fakeMic.startMic}
        deadMicSilenceMs={40}
      />
    </TestIntlProvider>,
  );

  fireEvent.click(button);
  await waitFor(() => assert.equal(controls.getAttribute("data-dictation-phase"), "listening"));
  act(() => {
    fakeTransport.emitReady();
    fakeMic.emitRms(0);
  });

  const enBanner = await screen.findByTestId("composer-voice-dictation-error");
  assert.match(
    enBanner.textContent ?? "",
    /No sound from your microphone, so dictation stopped\. Check that it isn't muted, or try another input device\./,
  );

  fireEvent.click(button);
  await waitFor(() => assert.equal(controls.getAttribute("data-dictation-phase"), "listening"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null, "starting a fresh session must auto-dismiss mic_silent");
});

test("accidental short tap (< 500 ms) returns silently to idle without error or HTTP fallback banner (#wg-live:#46)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeMic = createFakeMicFactory();
  let fetchCalls = 0;

  render(
    <HookHarness
      channelId={CHANNEL_ID}
      startMic={fakeMic.startMic}
      httpFallback
      opusEnv={null}
      stopPostRollMs={0}
      slowFallbackDelayMs={10}
      minRecordingMs={500}
      requestPermit={async () => {
        throw new TypeError("offline");
      }}
      fetch={async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 503 });
      }}
    />,
    { wrapper: TestIntlProvider },
  );

  const controls = await screen.findByTestId("composer-voice-dictation-controls");
  const button = await screen.findByTestId("composer-voice-dictation-button");

  fireEvent.click(button);
  await waitFor(() => assert.equal(controls.getAttribute("data-dictation-phase"), "listening"));
  act(() => {
    fakeMic.emitRms(0.08);
  });
  // Stop immediately (< 500 ms) -> silent discard.
  fireEvent.click(button);

  await waitFor(() => assert.equal(controls.getAttribute("data-dictation-phase"), "idle"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 35)));

  assert.equal(fetchCalls, 0, "short-tap discard must not upload via HTTP fallback");
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-fallback-uploading") === null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-fallback-retry") === null);
});

test("final-60s duration countdown renders non-dismissible tabular-nums info Banner, announces only at appearance and 10 s, and respects banner precedence (#wg-live:#46)", async () => {
  const onDismissError = vi.fn();
  const baseProps = {
    error: null as VoiceDictationError | null,
    lowQuota: { used: 7100, limit: 7200, remaining: 100, resetsAt: "2026-12-02T00:00:00Z", unit: "seconds" as const },
    onDismissError,
    onDismissLowQuota: () => undefined,
  };

  // 1. Direct Banner + sr-only milestone announcement + singular/plural + precedence assertions.
  const view = render(
    <TestIntlProvider locale="en">
      <ComposerVoiceDictationNotice
        {...baseProps}
        durationWarning={{ remainingSeconds: 60, maxDurationSeconds: 600, capReason: "session_limit" }}
      />
    </TestIntlProvider>,
  );

  const banner60 = screen.getByTestId("composer-voice-dictation-duration-warning");
  assert.equal(banner60.getAttribute("data-cap-reason"), "session_limit");
  assert.equal(banner60.getAttribute("role"), null, "ticking Banner must set live={false}");
  assert.equal(banner60.getAttribute("aria-live"), null, "ticking Banner must not announce every second");
  assert.equal(banner60.querySelectorAll("button").length, 0, "countdown Banner must be non-dismissible (no ×)");
  assert.ok(banner60.querySelector(".tabular-nums") !== null, "countdown text must use tabular-nums");
  assert.match(banner60.textContent ?? "", /60 seconds left in this recording/);
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null, "countdown takes precedence over lowQuota");

  const srRegion = screen.getByTestId("composer-voice-dictation-duration-announcement");
  assert.equal(srRegion.getAttribute("role"), "status");
  assert.equal(srRegion.getAttribute("aria-live"), "polite");
  assert.equal(srRegion.textContent, "60 seconds left in this recording");

  // Ticking down to 59 s and 11 s updates visible text but keeps sr-only announcement silent (unchanged).
  view.rerender(
    <TestIntlProvider locale="en">
      <ComposerVoiceDictationNotice
        {...baseProps}
        durationWarning={{ remainingSeconds: 59, maxDurationSeconds: 600, capReason: "session_limit" }}
      />
    </TestIntlProvider>,
  );
  assert.match(screen.getByTestId("composer-voice-dictation-duration-warning").textContent ?? "", /59 seconds left in this recording/);
  assert.equal(screen.getByTestId("composer-voice-dictation-duration-announcement").textContent, "60 seconds left in this recording");

  view.rerender(
    <TestIntlProvider locale="en">
      <ComposerVoiceDictationNotice
        {...baseProps}
        durationWarning={{ remainingSeconds: 11, maxDurationSeconds: 600, capReason: "session_limit" }}
      />
    </TestIntlProvider>,
  );
  assert.equal(screen.getByTestId("composer-voice-dictation-duration-announcement").textContent, "60 seconds left in this recording");

  // At 10 s, sr-only region announces once more, then stays quiet through 9 s and 1 s (singular).
  view.rerender(
    <TestIntlProvider locale="en">
      <ComposerVoiceDictationNotice
        {...baseProps}
        durationWarning={{ remainingSeconds: 10, maxDurationSeconds: 600, capReason: "session_limit" }}
      />
    </TestIntlProvider>,
  );
  assert.equal(screen.getByTestId("composer-voice-dictation-duration-announcement").textContent, "10 seconds left in this recording");

  view.rerender(
    <TestIntlProvider locale="en">
      <ComposerVoiceDictationNotice
        {...baseProps}
        durationWarning={{ remainingSeconds: 1, maxDurationSeconds: 600, capReason: "session_limit" }}
      />
    </TestIntlProvider>,
  );
  assert.match(screen.getByTestId("composer-voice-dictation-duration-warning").textContent ?? "", /1 second left in this recording/);
  assert.equal(screen.getByTestId("composer-voice-dictation-duration-announcement").textContent, "10 seconds left in this recording");

  // Higher-priority warning error overrides countdown; dismissing/clearing error restores countdown.
  view.rerender(
    <TestIntlProvider locale="en">
      <ComposerVoiceDictationNotice
        {...baseProps}
        error={{ code: "network", message: "Connection dropped" }}
        durationWarning={{ remainingSeconds: 8, maxDurationSeconds: 600, capReason: "session_limit" }}
      />
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") !== null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-duration-warning") === null);

  view.rerender(
    <TestIntlProvider locale="zh-cn">
      <ComposerVoiceDictationNotice
        {...baseProps}
        error={null}
        durationWarning={{ remainingSeconds: 45, maxDurationSeconds: 45, capReason: "quota" }}
      />
    </TestIntlProvider>,
  );
  const zhQuotaBanner = screen.getByTestId("composer-voice-dictation-duration-warning");
  assert.equal(zhQuotaBanner.getAttribute("data-cap-reason"), "quota");
  assert.match(zhQuotaBanner.textContent ?? "", /今日听写额度还剩 45 秒/);
  view.unmount();

  // 2. End-to-end hook wiring: permit with quota remaining <= 60 s surfaces countdown immediately and clears on stop.
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeMic = createFakeMicFactory();
  let wsInstance: {
    readyState: number;
    binaryType: string;
    onopen: ((e: Event) => void) | null;
    onmessage: ((e: MessageEvent) => void) | null;
    onerror: ((e: Event) => void) | null;
    onclose: ((e: CloseEvent) => void) | null;
    send: (d: string | ArrayBuffer) => void;
    close: () => void;
  } | null = null;

  render(
    <TestIntlProvider locale="zh-cn">
      <HookHarness
        channelId={CHANNEL_ID}
        startMic={fakeMic.startMic}
        opusEnv={null}
        stopPostRollMs={0}
        durationWarningThresholdSeconds={60}
        requestPermit={async () => ({
          permit: "hv2_countdown_ui",
          sessionId: "jti_countdown_ui",
          url: "wss://live.holt.test/v1/stream",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          maxDurationSeconds: 600,
          quota: {
            usedSeconds: 7155,
            limitSeconds: 7200,
            remainingSeconds: 45,
            resetsAt: "2026-12-02T00:00:00Z",
          },
        })}
        createWebSocket={() => {
          wsInstance = {
            readyState: 0,
            binaryType: "blob",
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send: () => undefined,
            close: () => {
              if (wsInstance) wsInstance.readyState = 3;
            },
          };
          return wsInstance as unknown as DictationWebSocketLike;
        }}
      />
    </TestIntlProvider>,
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(button);
  await waitFor(() => assert.ok(wsInstance !== null));
  act(() => {
    wsInstance!.readyState = 1;
    wsInstance!.onopen?.({} as Event);
    wsInstance!.onmessage?.({ data: JSON.stringify({ deck: "ready" }) } as MessageEvent);
  });

  const liveCountdown = await screen.findByTestId("composer-voice-dictation-duration-warning");
  assert.equal(liveCountdown.getAttribute("data-cap-reason"), "quota");
  assert.match(liveCountdown.textContent ?? "", /今日听写额度还剩 4[45] 秒/);

  fireEvent.click(button);
  act(() => {
    wsInstance!.onmessage?.({ data: JSON.stringify({ deck: "done" }) } as MessageEvent);
  });
  await waitFor(() => {
    assert.ok(screen.queryByTestId("composer-voice-dictation-duration-warning") === null);
  });
});

// ---------------------------------------------------------------------------
// Personal voice dictation dictionary Settings Card 2 + post-send overlay (#wg-live:#47)
// ---------------------------------------------------------------------------

function makeDictionaryEntry(id: string, term: string, source: "manual" | "learned" = "manual"): VoiceDictationDictionaryEntry {
  return {
    id,
    term,
    source,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  };
}

function makeDictionaryApiError(status: number, data: unknown): AxiosError {
  return new AxiosError(
    `HTTP ${status}`,
    "ERR_BAD_REQUEST",
    undefined,
    undefined,
    {
      status,
      statusText: String(status),
      headers: new AxiosHeaders(),
      config: { headers: new AxiosHeaders() },
      data,
    },
  );
}

test("Settings › Voice dictation Card 2 hides when flag OFF & empty, and renders read-only cleanup mode when flag OFF with saved terms (#wg-live:#47)", async () => {
  const storage = createMicSettingsMemoryStorage();
  const fake = createFakeSettingsMediaDevices([{ kind: "audioinput", deviceId: "", groupId: "", label: "" }]);

  useAuthStore.setState({ user: { id: "user-dict-1", name: "alice" } as never });
  seedVoiceSettingsServer("member", true);
  setServerFeatureFlagForTests("srv-voice-settings-test", VOICE_DICTATION_DICTIONARY_FLAG_KEY, false);

  // Flag OFF + empty -> Card 2 completely hidden
  api.get = (async () => ({
    data: {
      settings: { enabled: true, autoLearnEnabled: false },
      entries: [],
      limits: { ...VOICE_DICTATION_DICTIONARY_LIMITS },
    },
  })) as typeof api.get;

  const view = render(wrapVoiceSettings(<VoiceDictationTabContent mediaDevices={fake.mediaDevices} storage={storage} />, "zh-CN"));
  await waitFor(() => {
    assert.equal(useVoiceDictationDictionaryStore.getState().status, "ready");
  });
  assert.ok(screen.queryByTestId("voice-dictation-dictionary-section") === null);
  assert.equal(screen.getByTestId("voice-dictation-settings-section").children.length, 1);
  view.unmount();

  // Flag OFF + existing entries -> read-only cleanup mode (no switches, no add input; delete & clear work)
  const deletedIds: string[] = [];
  let clearCalls = 0;
  api.get = (async () => ({
    data: {
      settings: { enabled: true, autoLearnEnabled: false },
      entries: [
        makeDictionaryEntry("e-1", "ScopeDB"),
        makeDictionaryEntry("e-2", "holt-live"),
      ],
      limits: { ...VOICE_DICTATION_DICTIONARY_LIMITS },
    },
  })) as typeof api.get;
  api.delete = (async (url: string) => {
    if (url === "/voice/dictation/dictionary") {
      clearCalls += 1;
      return { data: { deletedCount: 1 } };
    }
    deletedIds.push(url);
    return { data: "" };
  }) as typeof api.delete;
  resetVoiceDictationDictionaryStoreForTests();

  render(wrapVoiceSettings(<VoiceDictationTabContent mediaDevices={fake.mediaDevices} storage={storage} />, "zh-CN"));
  const desc = await screen.findByTestId("voice-dictation-dictionary-description");
  assert.equal(desc.textContent, "个人词典暂时停用。你可以删除已保存的词条。");
  assert.ok(screen.queryByTestId("voice-dictation-dictionary-enabled-switch") === null);
  assert.ok(screen.queryByTestId("voice-dictation-dictionary-autolearn-switch") === null);
  assert.ok(screen.queryByTestId("voice-dictation-dictionary-input") === null);
  assert.equal(screen.getByTestId("voice-dictation-dictionary-count").textContent, "2 / 200");

  // Delete single entry by aria-label
  fireEvent.click(screen.getByRole("button", { name: "删除「ScopeDB」" }));
  await waitFor(() => {
    assert.equal(screen.getByTestId("voice-dictation-dictionary-count").textContent, "1 / 200");
  });
  assert.deepEqual(deletedIds, ["/voice/dictation/dictionary/e-1"]);

  // Clear all via ConfirmDialog removes remaining term and hides Card 2
  fireEvent.click(screen.getByTestId("voice-dictation-dictionary-clear-button"));
  const confirmBtn = await screen.findByTestId("voice-dictation-dictionary-clear-confirm");
  assert.equal(confirmBtn.textContent, "清空");
  fireEvent.click(confirmBtn);
  await waitFor(() => {
    assert.ok(screen.queryByTestId("voice-dictation-dictionary-section") === null);
  });
  assert.equal(clearCalls, 1);
});

test("Settings › Voice dictation Card 2 supports add (Enter + button), enabled OFF without locking terms, 200-term full error with input enabled, invalid_term errors, and clear all purge (#wg-live:#47)", async () => {
  useAuthStore.setState({ user: { id: "user-dict-2", name: "alice" } as never });
  seedVoiceSettingsServer("member", true);
  setServerFeatureFlagForTests("srv-voice-settings-test", VOICE_DICTATION_DICTIONARY_FLAG_KEY, true);

  let nextId = 1;
  const posted: Array<{ term: string; source: string }> = [];
  const patched: Array<Record<string, boolean>> = [];

  api.get = (async () => ({
    data: {
      settings: { enabled: true, autoLearnEnabled: false },
      entries: [],
      limits: { ...VOICE_DICTATION_DICTIONARY_LIMITS },
    },
  })) as typeof api.get;
  api.post = (async (_url: string, body: unknown) => {
    const payload = body as { term: string; source: "manual" | "learned" };
    if (payload.term === "ServerControlErr") {
      throw makeDictionaryApiError(400, { code: "invalid_term", details: { reason: "control_chars" } });
    }
    posted.push(payload);
    const id = `entry-${nextId++}`;
    return { data: { created: true, entry: makeDictionaryEntry(id, payload.term, payload.source) } };
  }) as typeof api.post;
  api.patch = (async (_url: string, body: unknown) => {
    const patch = body as { enabled?: boolean; autoLearnEnabled?: boolean };
    patched.push(patch);
    const cur = useVoiceDictationDictionaryStore.getState().settings;
    return {
      data: {
        settings: {
          enabled: patch.enabled ?? cur.enabled,
          autoLearnEnabled: patch.autoLearnEnabled ?? cur.autoLearnEnabled,
        },
      },
    };
  }) as typeof api.patch;
  api.delete = (async (url: string) => {
    if (url === "/voice/dictation/dictionary") return { data: { deletedCount: 2 } };
    return { data: "" };
  }) as typeof api.delete;

  render(wrapVoiceSettings(<PersonalDictionaryVoiceDictationCard />, "en"));
  await screen.findByTestId("voice-dictation-dictionary-empty");
  assert.equal(screen.getByTestId("voice-dictation-dictionary-count").textContent, "0 / 200");
  assert.equal(
    screen.getByTestId("voice-dictation-dictionary-description").textContent,
    "Add names, projects and terms you say often, and dictation will get them right.",
  );
  assert.equal(
    document.getElementById("voice-dictation-dictionary-autolearn-label")?.textContent,
    "Learn automatically",
  );
  assert.equal(
    document.getElementById("voice-dictation-dictionary-autolearn-description")?.textContent,
    "Gets more accurate the more you use it.",
  );

  // Add via button
  const input = screen.getByTestId("voice-dictation-dictionary-input") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "ScopeDB" } });
  fireEvent.click(screen.getByTestId("voice-dictation-dictionary-add-button"));
  await waitFor(() => {
    assert.equal(screen.getByTestId("voice-dictation-dictionary-count").textContent, "1 / 200");
  });

  // Add via Enter key -> newest first
  fireEvent.change(input, { target: { value: "holt-live" } });
  fireEvent.submit(input.form!);
  await waitFor(() => {
    assert.equal(screen.getByTestId("voice-dictation-dictionary-count").textContent, "2 / 200");
  });
  const chips = screen.getAllByTestId("voice-dictation-dictionary-chip");
  assert.deepEqual(
    chips.map((el) => el.querySelector("span")?.textContent),
    ["holt-live", "ScopeDB"],
  );
  assert.equal(Boolean(screen.getByRole("button", { name: "Remove holt-live" })), true);

  // Toggling `enabled` OFF must NOT disable/lock input, Add button, chips, remove buttons, or Clear button
  const enabledSwitch = screen.getByTestId("voice-dictation-dictionary-enabled-switch");
  fireEvent.click(enabledSwitch);
  await waitFor(() => {
    assert.equal(useVoiceDictationDictionaryStore.getState().settings.enabled, false);
  });
  assert.equal(input.disabled, false);
  fireEvent.change(input, { target: { value: "Playwright" } });
  assert.equal((screen.getByTestId("voice-dictation-dictionary-add-button") as HTMLButtonElement).disabled, false);
  assert.equal((screen.getByRole("button", { name: "Remove ScopeDB" }) as HTMLButtonElement).disabled, false);
  assert.equal((screen.getByTestId("voice-dictation-dictionary-clear-button") as HTMLButtonElement).disabled, false);

  // Invalid term inline errors (client + server)
  fireEvent.change(input, { target: { value: "   " } });
  fireEvent.submit(input.form!);
  assert.match(screen.getByTestId("voice-dictation-dictionary-add-error").textContent ?? "", /Enter a term to add/);

  fireEvent.change(input, { target: { value: "<bad>" } });
  fireEvent.submit(input.form!);
  assert.match(screen.getByTestId("voice-dictation-dictionary-add-error").textContent ?? "", /can’t include <, >, `, or commas/);

  fireEvent.change(input, { target: { value: "ServerControlErr" } });
  fireEvent.submit(input.form!);
  await waitFor(() => {
    assert.match(
      screen.getByTestId("voice-dictation-dictionary-add-error").textContent ?? "",
      /line breaks or control characters/,
    );
  });

  // Toggling autoLearnEnabled ON then OFF purges local learning bucket immediately
  const autoLearnSwitch = screen.getByTestId("voice-dictation-dictionary-autolearn-switch");
  fireEvent.click(autoLearnSwitch);
  await waitFor(() => {
    assert.equal(useVoiceDictationDictionaryStore.getState().settings.autoLearnEnabled, true);
  });
  recordVoiceDictationDictionaryCandidates({
    userId: "user-dict-2",
    serverId: "srv-voice-settings-test",
    candidates: [{ term: "Soniox", normalizedTerm: "soniox" }],
  });
  assert.equal(
    readVoiceDictationDictionaryLearningBucket({ userId: "user-dict-2", serverId: "srv-voice-settings-test" }).length,
    1,
  );
  fireEvent.click(autoLearnSwitch);
  await waitFor(() => {
    assert.equal(useVoiceDictationDictionaryStore.getState().settings.autoLearnEnabled, false);
  });
  assert.equal(
    readVoiceDictationDictionaryLearningBucket({ userId: "user-dict-2", serverId: "srv-voice-settings-test" }).length,
    0,
  );

  // At 200 / 200 terms: input and Add button (with text) stay ENABLED, and clicking Add shows exact inline full error
  const fullEntries = Array.from({ length: 200 }, (_, i) => makeDictionaryEntry(`full-${i}`, `Term${i}`));
  act(() => {
    seedVoiceDictationDictionaryStoreForTests({
      userId: "user-dict-2",
      settings: { enabled: true, autoLearnEnabled: false },
      entries: fullEntries,
    });
  });
  assert.equal(screen.getByTestId("voice-dictation-dictionary-count").textContent, "200 / 200");
  assert.equal(input.disabled, false, "input MUST remain enabled even at 200 terms");
  fireEvent.change(input, { target: { value: "TermOverflow" } });
  const addButtonAtFull = screen.getByTestId("voice-dictation-dictionary-add-button") as HTMLButtonElement;
  assert.equal(addButtonAtFull.disabled, false, "Add button MUST remain enabled with text even at 200 terms");
  fireEvent.click(addButtonAtFull);
  assert.equal(
    screen.getByTestId("voice-dictation-dictionary-add-error").textContent,
    "Your dictionary is full (200 terms). Remove some to add more.",
  );

  // ConfirmDialog clear all deletes all terms and purges local learning bucket
  recordVoiceDictationDictionaryCandidates({
    userId: "user-dict-2",
    serverId: "srv-voice-settings-test",
    candidates: [{ term: "Playwright", normalizedTerm: "playwright" }],
  });
  fireEvent.click(screen.getByTestId("voice-dictation-dictionary-clear-button"));
  const confirmButton = await screen.findByTestId("voice-dictation-dictionary-clear-confirm");
  assert.equal(confirmButton.textContent, "Clear all terms");
  assert.match(document.body.textContent ?? "", /This deletes all 200 terms on all your devices\. You can’t undo this\./);
  fireEvent.click(confirmButton);
  await waitFor(() => {
    assert.equal(screen.getByTestId("voice-dictation-dictionary-count").textContent, "0 / 200");
  });
  assert.equal(
    readVoiceDictationDictionaryLearningBucket({ userId: "user-dict-2", serverId: "srv-voice-settings-test" }).length,
    0,
  );
  assert.equal(posted.length, 2);
  assert.equal(patched.length, 3);
});

test("Composer silent auto-learning gates on settings/privacy, POSTs silently on 2nd correction without prompt/toast, respects 90d cross-server delete cooldown, and handles 409 auto_learn_disabled & silent drops (#wg-live:#53)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, sampleFlagEnabled: true, dictionaryFlagEnabled: true, role: "member" });

  let nowMs = 1_700_000_000_000;
  const storage = createMicSettingsMemoryStorage();
  // Mark first-time notice already seen here so this test focuses on silent post-send learning & feedback interaction.
  markVoiceDictationAutoLearnNoticeSeen({ userId: "user-1", storage });
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  // Seed ready dictionary with autoLearnEnabled: false first -> must NOT learn
  seedVoiceDictationDictionaryStoreForTests({
    userId: "user-1",
    settings: { enabled: true, autoLearnEnabled: false },
    entries: [],
  });

  const addedTerms: Array<{ term: string; source: string }> = [];
  let postBehavior: "ok" | "auto_learn_disabled" | "dictionary_full" | "invalid_term" | "disabled" | "rate_limited" | "network" = "ok";
  api.post = (async (url: string, body?: unknown) => {
    if (url === "/feature-flags/evaluate") {
      const keys = (body as { keys?: string[] } | undefined)?.keys ?? [];
      return {
        data: {
          evaluations: keys.map((key) => ({
            key,
            enabled: key === VOICE_DICTATION_FEATURE_FLAG_KEY
              || key === VOICE_FEEDBACK_SAMPLE_FLAG_KEY
              || key === VOICE_DICTATION_DICTIONARY_FLAG_KEY,
          })),
        },
      };
    }
    if (url === "/voice/dictation/dictionary") {
      const payload = body as { term: string; source: "manual" | "learned" };
      addedTerms.push(payload);
      if (postBehavior === "auto_learn_disabled") {
        throw makeDictionaryApiError(409, { code: "auto_learn_disabled", error: "Automatic dictionary learning is turned off." });
      }
      if (postBehavior === "dictionary_full") {
        throw makeDictionaryApiError(409, { code: "dictionary_limit_reached", details: { maxEntries: 200 } });
      }
      if (postBehavior === "invalid_term") {
        throw makeDictionaryApiError(400, { code: "invalid_term", details: { reason: "not_useful" } });
      }
      if (postBehavior === "disabled") {
        throw makeDictionaryApiError(404, { code: "voice_dictation_dictionary_disabled" });
      }
      if (postBehavior === "rate_limited") {
        throw makeDictionaryApiError(429, { code: "dictionary_rate_limited" });
      }
      if (postBehavior === "network") {
        throw new Error("Network Error");
      }
      return {
        data: {
          created: true,
          entry: makeDictionaryEntry(`learned-${addedTerms.length}`, payload.term, payload.source),
        },
      };
    }
    throw new Error(`unexpected POST ${url}`);
  }) as typeof api.post;

  const view = render(
    <TestIntlProvider locale="en" messages={en}>
      <HookHarness
        channelId={CHANNEL_ID}
        transport={fakeTransport.transport}
        startMic={fakeMic.startMic}
        stopPostRollMs={0}
        dictionaryLearningStorage={storage}
        now={() => nowMs}
      />
    </TestIntlProvider>,
  );

  const runDictationAndSend = async (sessionId: string, dictated: string, edited: string) => {
    const button = await screen.findByTestId("composer-voice-dictation-button");
    const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
    const nextConnectCount = fakeTransport.connectCount + 1;
    fireEvent.click(button);
    await waitFor(() => assert.equal(fakeTransport.connectCount, nextConnectCount));
    act(() => {
      fakeTransport.emitSessionMeta({ sessionId });
      fakeTransport.emitReady();
      fakeTransport.emitFinal(dictated);
      fakeTransport.emitFinished();
    });
    await waitFor(() => assert.equal(textarea.value, dictated));
    fireEvent.change(textarea, { target: { value: edited } });
    fireEvent.click(screen.getByTestId("harness-submit"));
  };

  // 1. With autoLearnEnabled OFF -> never writes to learning store or POSTs
  await runDictationAndSend("s-off-1", "check scope db now", "check ScopeDB now");
  await runDictationAndSend("s-off-2", "test scope db today", "test ScopeDB today");
  assert.equal(readVoiceDictationDictionaryLearningBucket({ userId: "user-1", serverId: "server-1", nowMs, storage }).length, 0);
  assert.equal(addedTerms.length, 0);

  // 2. With settings.enabled OFF (even when autoLearnEnabled ON) -> never learns
  act(() => {
    seedVoiceDictationDictionaryStoreForTests({
      userId: "user-1",
      settings: { enabled: false, autoLearnEnabled: true },
      entries: [],
    });
  });
  await runDictationAndSend("s-disabled-1", "check scope db now", "check ScopeDB now");
  await runDictationAndSend("s-disabled-2", "test scope db today", "test ScopeDB today");
  assert.equal(addedTerms.length, 0);

  // 3. With privacyMode ON -> never learns
  act(() => {
    seedVoiceDictationDictionaryStoreForTests({
      userId: "user-1",
      settings: { enabled: true, autoLearnEnabled: true },
      entries: [],
    });
    resetPrivacyModeForTests();
    setPrivacyMode(true);
  });
  await runDictationAndSend("s-priv-1", "check scope db now", "check ScopeDB now");
  await runDictationAndSend("s-priv-2", "test scope db today", "test ScopeDB today");
  assert.equal(readVoiceDictationDictionaryLearningBucket({ userId: "user-1", serverId: "server-1", nowMs, storage }).length, 0);
  assert.equal(addedTerms.length, 0);

  // 4. PrivacyMode OFF + settings.enabled & autoLearnEnabled ON -> 1st edit records count=1 (no POST), 2nd edit silently POSTs!
  resetVoiceDictationFeedbackPolicyForTest();
  act(() => {
    resetPrivacyModeForTests();
    setPrivacyMode(false);
  });
  await runDictationAndSend("s-learn-1", "check scope db now", "check ScopeDB now");
  // Wait for the lazy-loaded auto-learn chunk to finish recording the 1st correction.
  await waitFor(() => {
    assert.equal(readVoiceDictationDictionaryLearningBucket({ userId: "user-1", serverId: "server-1", nowMs, storage }).length, 1);
  }, { timeout: 5_000 });
  assert.equal(addedTerms.length, 0);

  // Dismiss feedback from s-learn-1 & reset cooldown to prove silent auto-learn does NOT suppress feedback
  const s1Dismiss = await screen.findByTestId("composer-voice-dictation-feedback-dismiss");
  fireEvent.click(s1Dismiss);
  resetVoiceDictationFeedbackPolicyForTest();

  nowMs += 1_000;
  await runDictationAndSend("s-learn-2", "please deploy scope db now", "please deploy ScopeDB now");

  await waitFor(() => {
    assert.deepEqual(addedTerms, [{ term: "ScopeDB", source: "learned" }]);
    assert.equal(
      useVoiceDictationDictionaryStore.getState().entries.some((e) => e.term === "ScopeDB"),
      true,
      "silent auto-learn updates store entries on 200/201",
    );
    assert.equal(
      readVoiceDictationDictionaryLearningBucket({ userId: "user-1", serverId: "server-1", nowMs, storage }).length,
      0,
      "candidate removed from local bucket after silent auto-learn",
    );
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-dictionary-suggestion") === null, "no confirmation overlay");
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null, "no error banner");
  // Feedback strip still renders normally (silent learning does not block it)
  await screen.findByTestId("composer-voice-dictation-feedback");

  // 5. 90-day local cooldown after manual delete blocks silent re-learning across servers
  recordVoiceDictationDictionaryDeleteCooldown({ userId: "user-1", term: "holt-live", nowMs, storage });
  nowMs += 1_000;
  await runDictationAndSend("s-cool-1", "restart halt live please", "restart holt-live please");
  nowMs += 1_000;
  await runDictationAndSend("s-cool-2", "check halt live logs", "check holt-live logs");
  assert.equal(addedTerms.length, 1, "term in 90-day delete cooldown must not be silently re-POSTed");

  // 6. Silent drop with NO retry & candidate removal on 409 full, 400 invalid_term, 404 disabled, 429, and network error
  const silentErrors: Array<{ kind: typeof postBehavior; raw: string; edited: string }> = [
    { kind: "dictionary_full", raw: "test sonic ox api", edited: "test Soniox api" },
    { kind: "invalid_term", raw: "run play right suite", edited: "run Playwright suite" },
    { kind: "disabled", raw: "run vi test locally", edited: "run Vitest locally" },
    { kind: "rate_limited", raw: "check graph ql schema", edited: "check GraphQL schema" },
    { kind: "network", raw: "deploy post gres node", edited: "deploy Postgres node" },
  ];
  for (const [idx, scenario] of silentErrors.entries()) {
    postBehavior = scenario.kind;
    const beforeCount = addedTerms.length;
    nowMs += 1_000;
    await runDictationAndSend(`s-err-${idx}-1`, scenario.raw, scenario.edited);
    nowMs += 1_000;
    await runDictationAndSend(`s-err-${idx}-2`, scenario.raw, scenario.edited);
    await waitFor(() => {
      assert.equal(addedTerms.length, beforeCount + 1);
    });
    // Wait for async silent drop cleanup to remove the candidate from local bucket
    await waitFor(() => {
      assert.equal(
        readVoiceDictationDictionaryLearningBucket({ userId: "user-1", serverId: "server-1", nowMs, storage }).length,
        0,
        `candidate must be removed after silent drop (${scenario.kind}) so subsequent sends do not re-POST`,
      );
    });
    assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null, `no error banner for ${scenario.kind}`);
  }

  // 7. 409 auto_learn_disabled -> silently drops, sets local autoLearnEnabled=false, and purges all candidates + 90d delete cooldowns
  postBehavior = "auto_learn_disabled";
  recordVoiceDictationDictionaryCandidates({
    userId: "user-1",
    serverId: "server-2",
    candidates: [{ term: "RaftUI", normalizedTerm: "raftui" }],
    nowMs,
    storage,
  });
  assert.equal(readVoiceDictationDictionaryDeleteCooldowns({ userId: "user-1", nowMs, storage }).length, 1);
  nowMs += 1_000;
  await runDictationAndSend("s-409-1", "test key cloak auth", "test Keycloak auth");
  nowMs += 1_000;
  await runDictationAndSend("s-409-2", "check key cloak login", "check Keycloak login");
  await waitFor(() => {
    assert.equal(useVoiceDictationDictionaryStore.getState().settings.autoLearnEnabled, false);
    assert.equal(
      readVoiceDictationDictionaryLearningBucket({ userId: "user-1", serverId: "server-1", nowMs, storage }).length,
      0,
    );
    assert.equal(
      readVoiceDictationDictionaryLearningBucket({ userId: "user-1", serverId: "server-2", nowMs, storage }).length,
      0,
    );
    assert.equal(
      readVoiceDictationDictionaryDeleteCooldowns({ userId: "user-1", nowMs, storage }).length,
      0,
      "409 auto_learn_disabled must purge 90-day delete cooldowns as well",
    );
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);

  view.unmount();
});

test("First-time voice dictation auto-learn notice triggers non-blockingly on pointer/click/shortcut, stays across idle, navigates to Voice dictation settings, persists seen only on × or Open settings, and respects priority (#wg-live:#53)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, sampleFlagEnabled: true, dictionaryFlagEnabled: true, role: "member" });
  setPrivacyMode(false);
  useServerStore.setState({
    current: { id: "server-1", name: "Acme", slug: "acme", role: "member" } as never,
  });

  const storage = createMicSettingsMemoryStorage();
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  seedVoiceDictationDictionaryStoreForTests({
    userId: "user-1",
    settings: { enabled: true, autoLearnEnabled: true },
    entries: [],
  });

  // 1. Direct ComposerVoiceDictationNotice priority checks:
  //    error / fallbackNotice > durationWarning > infoNotice / lowQuota > autoLearnFirstUseNotice > feedbackTarget
  const sampleFeedback = {
    sessionId: "sess-fb",
    serverId: "server-1",
    raw: "hello",
    refined: "hello",
    sent: "hello",
    abandoned: false,
    startedAtMs: Date.now(),
    endedAtMs: Date.now(),
  };
  const priorityView = render(wrapVoiceSettings(
    <DeferredComposerVoiceDictationNotice
      error={null}
      lowQuota={null}
      onDismissError={() => {}}
      onDismissLowQuota={() => {}}
      autoLearnFirstUseNotice
      onDismissAutoLearnFirstUseNotice={() => {}}
      onOpenAutoLearnSettings={() => {}}
      feedbackTarget={sampleFeedback}
      onDismissFeedback={() => {}}
      onSubmitFeedback={async () => {}}
    />,
    "zh-CN",
  ));
  const zhNotice = screen.getByTestId("composer-voice-dictation-autolearn-notice");
  assert.match(
    zhNotice.textContent ?? "",
    /用得越多，听写越准。/,
  );
  const zhButtons = [...zhNotice.querySelectorAll("button")];
  assert.equal(zhButtons.length, 2, "must render ONLY Dismiss + Open settings inside BannerAction");
  assert.ok(zhNotice.querySelector("[data-banner-close]") === null, "Banner with actions must not render BannerClose ×");
  assert.equal(zhButtons[0]?.getAttribute("data-testid"), "composer-voice-dictation-autolearn-dismiss");
  assert.equal(zhButtons[0]?.textContent, "关闭");
  assert.equal(zhButtons[1]?.getAttribute("data-testid"), "composer-voice-dictation-autolearn-open-settings");
  assert.equal(zhButtons[1]?.textContent, "打开设置");
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "first-time notice beats feedback strip");

  // infoNotice suppresses autoLearnFirstUseNotice
  priorityView.rerender(wrapVoiceSettings(
    <DeferredComposerVoiceDictationNotice
      error={null}
      infoNotice={{ code: "mic_fallback_to_default" }}
      lowQuota={null}
      onDismissError={() => {}}
      onDismissInfoNotice={() => {}}
      onDismissLowQuota={() => {}}
      autoLearnFirstUseNotice
      onDismissAutoLearnFirstUseNotice={() => {}}
      onOpenAutoLearnSettings={() => {}}
    />,
    "zh-CN",
  ));
  assert.ok(screen.queryByTestId("composer-voice-dictation-info") !== null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);

  // lowQuota suppresses autoLearnFirstUseNotice
  priorityView.rerender(wrapVoiceSettings(
    <DeferredComposerVoiceDictationNotice
      error={null}
      lowQuota={{ used: 6900, limit: 7200, remaining: 300, resetsAt: "2026-12-03T00:00:00.000Z", unit: "seconds" }}
      onDismissError={() => {}}
      onDismissLowQuota={() => {}}
      autoLearnFirstUseNotice
      onDismissAutoLearnFirstUseNotice={() => {}}
      onOpenAutoLearnSettings={() => {}}
    />,
    "zh-CN",
  ));
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") !== null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);

  // durationWarning suppresses autoLearnFirstUseNotice
  priorityView.rerender(wrapVoiceSettings(
    <DeferredComposerVoiceDictationNotice
      error={null}
      lowQuota={null}
      durationWarning={{ capReason: "session", remainingSeconds: 45, maxDurationSeconds: 300 }}
      onDismissError={() => {}}
      onDismissLowQuota={() => {}}
      autoLearnFirstUseNotice
      onDismissAutoLearnFirstUseNotice={() => {}}
      onOpenAutoLearnSettings={() => {}}
    />,
    "zh-CN",
  ));
  assert.ok(screen.queryByTestId("composer-voice-dictation-duration-warning") !== null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);

  // error suppresses autoLearnFirstUseNotice
  priorityView.rerender(wrapVoiceSettings(
    <DeferredComposerVoiceDictationNotice
      error={{ code: "mic_permission" }}
      lowQuota={null}
      onDismissError={() => {}}
      onDismissLowQuota={() => {}}
      autoLearnFirstUseNotice
      onDismissAutoLearnFirstUseNotice={() => {}}
      onOpenAutoLearnSettings={() => {}}
    />,
    "zh-CN",
  ));
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") !== null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);
  priorityView.unmount();

  // 2. End-to-end hook behavior inside MemoryRouter
  function LocationProbe() {
    const loc = useLocation();
    return <span data-testid="router-location">{loc.pathname}</span>;
  }

  let failMicOnce = true;
  const controlledStartMic = async (opts: StartVoiceDictationMicOptions) => {
    if (failMicOnce) {
      failMicOnce = false;
      throw new DictationMicError("mic_permission", "denied");
    }
    return fakeMic.startMic(opts);
  };

  const view = render(
    <MemoryRouter initialEntries={["/s/acme/channel/c1"]}>
      <TestIntlProvider locale="en" messages={en}>
        <TooltipProvider>
          <LocationProbe />
          <HookHarness
            channelId={CHANNEL_ID}
            transport={fakeTransport.transport}
            startMic={controlledStartMic}
            stopPostRollMs={0}
            dictionaryLearningStorage={storage}
          />
        </TooltipProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );

  // Press 1 fails with mic_permission error -> error suppresses first-time notice AND does NOT mark seen!
  const micButton = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.click(micButton);
  await screen.findByTestId("composer-voice-dictation-error");
  assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);
  assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "user-1", storage }), false);

  // Dismiss error banner -> clean state (still unseen)
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dictation notice" }));
  assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);

  // Press 2 via pointerDown starts dictation immediately AND renders first-time notice with English copy
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
  textarea.focus();
  fireEvent.pointerDown(micButton, { button: 0, pointerId: 1, isPrimary: true });
  fireEvent.pointerUp(micButton, { button: 0, pointerId: 1, isPrimary: true });
  await waitFor(() => assert.equal(fakeTransport.callbacks !== null, true));
  const enNotice = await screen.findByTestId("composer-voice-dictation-autolearn-notice");
  assert.match(
    enNotice.textContent ?? "",
    /Gets more accurate the more you use it\./,
  );
  assert.equal(
    screen.getByTestId("composer-voice-dictation-autolearn-dismiss").textContent,
    "Dismiss",
  );
  assert.equal(
    screen.getByTestId("composer-voice-dictation-autolearn-open-settings").textContent,
    "Open settings",
  );
  // Non-focus-stealing mouseDown on buttons inside notice
  const openSettingsBtn = screen.getByTestId("composer-voice-dictation-autolearn-open-settings");
  const mdEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  openSettingsBtn.dispatchEvent(mdEvent);
  assert.equal(mdEvent.defaultPrevented, true, "notice buttons must preserve composer focus");

  // Finish dictation back to idle -> notice MUST remain visible (not cleared on idle and not auto-dismissed)
  act(() => {
    fakeTransport.emitSessionMeta({ sessionId: "s-first-1" });
    fakeTransport.emitReady();
    fakeTransport.emitFinal("hello world");
    fakeTransport.emitFinished();
  });
  await waitFor(() => assert.equal(textarea.value, "hello world"));
  assert.ok(
    screen.queryByTestId("composer-voice-dictation-autolearn-notice") !== null,
    "first-time notice must stay visible after dictation returns to idle",
  );
  assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "user-1", storage }), false, "not marked seen until × or Open settings clicked");

  // Turning autoLearnEnabled OFF clears notice WITHOUT marking it seen
  act(() => {
    useVoiceDictationDictionaryStore.setState((prev) => ({
      settings: { ...prev.settings, autoLearnEnabled: false },
    }));
  });
  await waitFor(() => {
    assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);
  });
  assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "user-1", storage }), false);

  // Re-enable autoLearnEnabled and start via keyboard shortcut (Ctrl+Shift+S / Cmd+Shift+S) -> triggers notice again!
  act(() => {
    useVoiceDictationDictionaryStore.setState((prev) => ({
      settings: { ...prev.settings, autoLearnEnabled: true },
    }));
  });
  fireEvent.keyDown(textarea, { key: "S", code: "KeyS", ctrlKey: true, shiftKey: true });
  await screen.findByTestId("composer-voice-dictation-autolearn-notice");

  // Clicking Open settings marks seen for user-1, hides notice, and navigates directly to Settings › Voice dictation!
  fireEvent.click(screen.getByTestId("composer-voice-dictation-autolearn-open-settings"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);
  assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "user-1", storage }), true);
  assert.equal(screen.getByTestId("router-location").textContent, "/s/acme/settings/voice-dictation");

  // Stop active dictation then press mic again for user-1 -> never shows again
  act(() => {
    fakeTransport.emitFinished();
  });
  fireEvent.click(micButton);
  assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);

  // Switch to user-2 (unseen on this device) -> first press triggers notice, clicking Dismiss marks seen for user-2
  act(() => {
    fakeTransport.emitFinished();
    useAuthStore.setState({ user: { id: "user-2", name: "bob" } as never });
    seedVoiceDictationDictionaryStoreForTests({
      userId: "user-2",
      settings: { enabled: true, autoLearnEnabled: true },
      entries: [],
    });
  });
  fireEvent.click(micButton);
  await screen.findByTestId("composer-voice-dictation-autolearn-notice");
  fireEvent.click(screen.getByTestId("composer-voice-dictation-autolearn-dismiss"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);
  assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "user-2", storage }), true);

  view.unmount();
});

test("Composer prunes >14d expired localStorage learning buckets even when dictionary flag or privacy mode is off (#17802)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, sampleFlagEnabled: false, dictionaryFlagEnabled: false, role: "member" });
  const nowMs = 1_700_000_000_000;
  const storage = createMicSettingsMemoryStorage();
  recordVoiceDictationDictionaryCandidates({
    userId: "user-1",
    serverId: "server-1",
    candidates: [{ term: "OldTerm", normalizedTerm: "oldterm" }],
    nowMs: nowMs - VOICE_DICTATION_LEARNING_TTL_MS - 10_000,
    storage,
  });
  assert.equal(storage.length, 1);

  setPrivacyMode(true);
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();
  const view = render(
    <TestIntlProvider locale="en" messages={en}>
      <HookHarness
        channelId={CHANNEL_ID}
        transport={fakeTransport.transport}
        startMic={fakeMic.startMic}
        dictionaryLearningStorage={storage}
        now={() => nowMs}
      />
    </TestIntlProvider>,
  );

  await waitFor(() => {
    assert.equal(storage.length, 0, ">14d expired learning bucket must be pruned even with flag OFF and privacyMode ON");
  });
  view.unmount();
});

test("Silent auto-learn re-checks user identity, privacy mode, and autoLearnEnabled before each candidate and deduplicates in-flight terms (#wg-live:#53)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, sampleFlagEnabled: false, dictionaryFlagEnabled: true, role: "member" });
  setPrivacyMode(false);
  const storage = createMicSettingsMemoryStorage();
  const nowMs = 1_700_000_000_000;
  seedVoiceDictationDictionaryStoreForTests({
    userId: "user-1",
    settings: { enabled: true, autoLearnEnabled: true },
    entries: [],
  });

  // Pre-seed two candidates at count=1 so a single message pushes both to count=2.
  recordVoiceDictationDictionaryCandidates({
    userId: "user-1",
    serverId: "server-1",
    candidates: [
      { term: "ScopeDB", normalizedTerm: "scopedb" },
      { term: "RisingWave", normalizedTerm: "risingwave" },
    ],
    nowMs: nowMs - 5_000,
    storage,
  });

  const requestedTerms: string[] = [];
  const resolvers: Array<(result: VoiceDictationDictionaryAddResult) => void> = [];
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  const view = render(
    <TestIntlProvider locale="en" messages={en}>
      <TooltipProvider>
        <HookHarness
          channelId={CHANNEL_ID}
          transport={fakeTransport.transport}
          startMic={fakeMic.startMic}
          stopPostRollMs={0}
          dictionaryLearningStorage={storage}
          now={() => nowMs}
          onAddDictionaryTerm={(term) => {
            requestedTerms.push(term);
            return new Promise<VoiceDictationDictionaryAddResult>((resolve) => {
              resolvers.push(resolve);
            });
          }}
        />
      </TooltipProvider>
    </TestIntlProvider>,
  );

  const micButton = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
  const submitButton = screen.getByTestId("harness-submit");

  const runDictateAndSubmit = async (sessionId: string, raw: string, edited: string) => {
    const nextConnectCount = fakeTransport.connectCount + 1;
    fireEvent.click(micButton);
    await waitFor(() => assert.equal(fakeTransport.connectCount, nextConnectCount));
    act(() => {
      fakeTransport.emitSessionMeta({ sessionId });
      fakeTransport.emitReady();
      fakeTransport.emitFinal(raw);
      fakeTransport.emitFinished();
    });
    await waitFor(() => assert.equal(textarea.value, raw));
    fireEvent.change(textarea, { target: { value: edited } });
    fireEvent.click(submitButton);
  };

  // Part A: While 1st term is in flight, switch user -> 2nd term must NOT be sent under the new user
  await runDictateAndSubmit(
    "s-mid-switch",
    "please check scope db cluster metrics and rising wave stream status today",
    "please check ScopeDB cluster metrics and RisingWave stream status today",
  );
  await waitFor(() => assert.equal(requestedTerms.length, 1), { timeout: 5_000 });
  const firstTerm = requestedTerms[0]!;

  act(() => {
    useAuthStore.setState({ user: { id: "user-2", name: "bob" } as never });
  });
  await act(async () => {
    resolvers.shift()?.({
      ok: true,
      created: true,
      entry: {
        id: "e-1",
        term: firstTerm,
        source: "learned",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
    });
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(requestedTerms.length, 1, "must abort remaining candidates after auth user switches mid-loop");

  // Part B: Same re-check stops mid-loop if privacyMode turns ON before the 2nd candidate
  act(() => {
    useAuthStore.setState({ user: { id: "user-1", name: "alice" } as never });
    seedVoiceDictationDictionaryStoreForTests({
      userId: "user-1",
      settings: { enabled: true, autoLearnEnabled: true },
      entries: [],
    });
    storage.clear();
  });
  recordVoiceDictationDictionaryCandidates({
    userId: "user-1",
    serverId: "server-1",
    candidates: [
      { term: "Soniox", normalizedTerm: "soniox" },
      { term: "Vitest", normalizedTerm: "vitest" },
    ],
    nowMs: nowMs - 4_000,
    storage,
  });
  requestedTerms.length = 0;
  await runDictateAndSubmit(
    "s-mid-priv",
    "please check sonic ox latency numbers and vi test runner timings today",
    "please check Soniox latency numbers and Vitest runner timings today",
  );
  await waitFor(() => assert.equal(requestedTerms.length, 1), { timeout: 5_000 });

  act(() => {
    resetPrivacyModeForTests();
    setPrivacyMode(true);
  });
  await act(async () => {
    resolvers.shift()?.({
      ok: true,
      created: true,
      entry: {
        id: "e-2",
        term: requestedTerms[0]!,
        source: "learned",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
    });
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(requestedTerms.length, 1, "must abort remaining candidates after privacy mode turns ON mid-loop");

  // Part B2: Same re-check stops mid-loop if autoLearnEnabled is turned OFF before the 2nd candidate
  act(() => {
    resetPrivacyModeForTests();
    setPrivacyMode(false);
    seedVoiceDictationDictionaryStoreForTests({
      userId: "user-1",
      settings: { enabled: true, autoLearnEnabled: true },
      entries: [],
    });
    storage.clear();
  });
  recordVoiceDictationDictionaryCandidates({
    userId: "user-1",
    serverId: "server-1",
    candidates: [
      { term: "Playwright", normalizedTerm: "playwright" },
      { term: "Postgres", normalizedTerm: "postgres" },
    ],
    nowMs: nowMs - 3_500,
    storage,
  });
  requestedTerms.length = 0;
  await runDictateAndSubmit(
    "s-mid-off",
    "please check play right browser tests and post gres replica health today",
    "please check Playwright browser tests and Postgres replica health today",
  );
  await waitFor(() => assert.equal(requestedTerms.length, 1), { timeout: 5_000 });

  act(() => {
    useVoiceDictationDictionaryStore.setState((prev) => ({
      settings: { ...prev.settings, autoLearnEnabled: false },
    }));
  });
  await act(async () => {
    resolvers.shift()?.({
      ok: true,
      created: true,
      entry: {
        id: "e-2b",
        term: requestedTerms[0]!,
        source: "learned",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
    });
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(requestedTerms.length, 1, "must abort remaining candidates after autoLearnEnabled turns OFF mid-loop");

  // Part C: Rapid duplicate send while the same term is still in flight must NOT send a 2nd concurrent POST
  act(() => {
    seedVoiceDictationDictionaryStoreForTests({
      userId: "user-1",
      settings: { enabled: true, autoLearnEnabled: true },
      entries: [],
    });
    storage.clear();
  });
  recordVoiceDictationDictionaryCandidates({
    userId: "user-1",
    serverId: "server-1",
    candidates: [{ term: "GraphQL", normalizedTerm: "graphql" }],
    nowMs: nowMs - 3_000,
    storage,
  });
  requestedTerms.length = 0;
  await runDictateAndSubmit("s-dedup-1", "please check graph ql schema today", "please check GraphQL schema today");
  await waitFor(() => assert.deepEqual(requestedTerms, ["GraphQL"]));

  // While the 1st POST is still pending, send another message also editing GraphQL (count -> 3)
  await runDictateAndSubmit("s-dedup-2", "please debug graph ql query today", "please debug GraphQL query today");
  await act(async () => {
    await Promise.resolve();
  });
  assert.deepEqual(requestedTerms, ["GraphQL"], "in-flight term must not be POSTed concurrently a second time");

  // Resolve 1st POST with 429 rate_limited -> candidate is dropped and no retry fires
  await act(async () => {
    resolvers.shift()?.({ ok: false, error: { kind: "rate_limited" } });
  });
  await waitFor(() => {
    assert.equal(
      readVoiceDictationDictionaryLearningBucket({ userId: "user-1", serverId: "server-1", nowMs, storage }).length,
      0,
    );
  });
  assert.deepEqual(requestedTerms, ["GraphQL"], "no implicit retry after 429");

  view.unmount();
});

test("First-time auto-learn notice shows immediately on cold-start lazy engine load before the chunk resolves (#wg-live:#53)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, sampleFlagEnabled: false, dictionaryFlagEnabled: true, role: "member" });
  setPrivacyMode(false);
  useServerStore.setState({
    current: { id: "server-1", name: "Acme", slug: "acme", role: "member" } as never,
  });
  seedVoiceDictationDictionaryStoreForTests({
    userId: "user-1",
    settings: { enabled: true, autoLearnEnabled: true },
    entries: [],
  });
  const storage = createMicSettingsMemoryStorage();
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();

  let resolveEngine!: (mod: typeof import("../voiceDictationEngine")) => void;
  __setVoiceDictationEngineLoaderForTest(() => new Promise((resolve) => {
    resolveEngine = resolve;
  }));

  try {
    const view = render(
      <MemoryRouter initialEntries={["/s/acme/channel/ch-1"]}>
        <TestIntlProvider locale="en" messages={en}>
          <TooltipProvider>
            <HookHarness
              channelId={CHANNEL_ID}
              transport={fakeTransport.transport}
              startMic={fakeMic.startMic}
              stopPostRollMs={0}
              dictionaryLearningStorage={storage}
            />
          </TooltipProvider>
        </TestIntlProvider>
      </MemoryRouter>,
    );

    // Cold-start click BEFORE engine chunk resolves: lazy host enters phase="starting" synchronously
    const coldMicButton = await screen.findByTestId("composer-voice-dictation-button");
    fireEvent.click(coldMicButton);
    await screen.findByTestId("composer-voice-dictation-autolearn-notice");
    assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "user-1", storage }), false);

    // Resolve the real engine module -> notice stays visible while listening
    const engineMod = await import("../voiceDictationEngine");
    await act(async () => {
      resolveEngine(engineMod);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") !== null);

    // Clicking Dismiss marks seen and closes the banner
    fireEvent.click(screen.getByTestId("composer-voice-dictation-autolearn-dismiss"));
    assert.ok(screen.queryByTestId("composer-voice-dictation-autolearn-notice") === null);
    assert.equal(hasSeenVoiceDictationAutoLearnNotice({ userId: "user-1", storage }), true);

    view.unmount();
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
  }
});

test("starting phase shows neutral loading ring without yellow halo or premature hold popover, cancels on click/Esc, and activates on mic ready (#wg-live:#58)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  let resolveMic: ((capture: VoiceDictationMicCapture) => void) | null = null;
  let stopCount = 0;
  const deferredMic = () => new Promise<VoiceDictationMicCapture>((resolve) => {
    resolveMic = resolve;
  });

  render(
    <HookHarness
      channelId={CHANNEL_ID}
      transport={fakeTransport.transport}
      startMic={deferredMic}
      holdThresholdMs={30}
      stopPostRollMs={0}
    />,
    { wrapper: TestIntlProvider },
  );

  const controls = await screen.findByTestId("composer-voice-dictation-controls");
  const button = screen.getByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
  const announcement = screen.getByTestId("composer-voice-dictation-announcement");
  const idleMic = micGlyphMetrics(button);

  // Hold past holdThresholdMs while getUserMedia is still pending: neutral spinner ring, NO halo, NO premature red-dot hold popover.
  fireEvent.pointerDown(button, { button: 0, pointerId: 21, isPrimary: true });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  assert.equal(controls.getAttribute("data-dictation-phase"), "starting");
  assert.equal(controls.getAttribute("data-dictation-gesture"), "holding");
  assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-hold-popover") === null, "hold popover must not open before mic is live");
  assert.equal(announcement.textContent, "Starting microphone…");
  assert.deepEqual(micGlyphMetrics(button), idleMic);

  // Mic resolves while WS has NOT emitted ready yet -> immediately enters listening with yellow halo + hold popover at 0:00 (no spinner).
  await act(async () => {
    resolveMic?.({
      flushAndStop: async () => undefined,
      stopImmediately: () => { stopCount += 1; },
    });
  });
  await waitFor(() => {
    assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null, "no spinner while WS connects after mic is live");
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));
  const holdPopover = await screen.findByTestId("composer-voice-dictation-hold-popover");
  assert.match(holdPopover.textContent ?? "", /Release to stop/);
  assert.match(holdPopover.textContent ?? "", /0:00/);
  assert.equal(announcement.textContent, "Release to stop");

  // Release stops and settles once transport finishes.
  fireEvent.pointerUp(button, { pointerId: 21 });
  await act(async () => {
    fakeTransport.emitReady();
  });
  await waitFor(() => {
    assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
  });

  // Second tap during starting cancels immediately back to idle (never enters finishing).
  fireEvent.pointerDown(button, { button: 0, pointerId: 22, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 22 });
  assert.equal(controls.getAttribute("data-dictation-phase"), "starting");
  assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));
  fireEvent.pointerDown(button, { button: 0, pointerId: 23, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 23 });
  assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
  assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null);

  // Escape during starting cancels immediately back to idle.
  fireEvent.pointerDown(button, { button: 0, pointerId: 24, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 24 });
  assert.equal(controls.getAttribute("data-dictation-phase"), "starting");
  fireEvent.keyDown(textarea, { key: "Escape", code: "Escape" });
  assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
  assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null);
  assert.equal(stopCount, 0);
});

test("finishing phase stays strictly non-blocking: synced exit with dotted underline, edit/send/restart/shortcut interrupt, and background error exit (#proj-mobile:#532)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport({ manualFinish: true });
  const fakeMic = createFakeMicFactory();

  const renders: Array<{ phase: string; hasProvisional: boolean }> = [];
  render(
    <HookHarness
      channelId={CHANNEL_ID}
      transport={fakeTransport.transport}
      startMic={fakeMic.startMic}
      stopPostRollMs={0}
      onRender={(snap) => renders.push(snap)}
    />,
    { wrapper: TestIntlProvider },
  );

  const controls = await screen.findByTestId("composer-voice-dictation-controls");
  const button = screen.getByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("harness-textarea") as HTMLTextAreaElement;
  const announcement = screen.getByTestId("composer-voice-dictation-announcement");
  const submitBtn = screen.getByTestId("harness-submit");
  const idleMic = micGlyphMetrics(button);

  // 1. Stop with provisional text -> finishing spinner ring + dotted underline stay visible together, then clear together on final.
  fireEvent.click(button);
  await act(async () => {});
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitPartial("Draft phrase");
  });
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));
  assert.ok(screen.getByTestId("composer-voice-dictation-provisional-underline"));

  fireEvent.click(button);
  assert.equal(controls.getAttribute("data-dictation-phase"), "finishing");
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.equal(button.getAttribute("aria-busy"), null);
  assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
  assert.ok(screen.getByTestId("composer-voice-dictation-provisional-underline"));
  assert.equal(announcement.textContent, "Finishing dictation…");
  assert.deepEqual(micGlyphMetrics(button), idleMic);

  renders.length = 0;
  await act(async () => {
    fakeTransport.emitFinal("Draft phrase.");
  });
  assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
  assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null);
  assert.ok(renders.length >= 1);
  assert.ok(
    renders.every((r) => !(r.phase === "finishing" && !r.hasProvisional) && !(r.phase === "idle" && r.hasProvisional)),
    `button finishing state and provisional underline must exit in the same React render, got ${JSON.stringify(renders)}`,
  );
  assert.deepEqual(renders[renders.length - 1], { phase: "idle", hasProvisional: false });
  await act(async () => {
    fakeTransport.emitFinished();
  });

  // 2. Clicking the mic button while finishing immediately ends finishing, keeps text, discards late final, and starts a new recording!
  fireEvent.click(submitBtn);
  assert.equal(textarea.value, "");
  fireEvent.click(button);
  await act(async () => {});
  const oldCallbacks = fakeTransport.callbacks;
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitPartial("Keep me");
  });
  fireEvent.click(button);
  assert.equal(controls.getAttribute("data-dictation-phase"), "finishing");
  assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));
  assert.ok(screen.getByTestId("composer-voice-dictation-provisional-underline"));

  const connectsBeforeRestart = fakeTransport.connectCount;
  fireEvent.pointerDown(button, { button: 0, pointerId: 33, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 33 });
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null);
  await waitFor(() => {
    assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
  });
  assert.equal(fakeTransport.connectCount, connectsBeforeRestart + 1, "tapping mic during finishing immediately starts a new recording");
  assert.equal(textarea.value, "Keep me", "existing dictated text is preserved across finishing restart");
  // Late final from the aborted first session must be discarded.
  await act(async () => {
    oldCallbacks?.onFinal("Stale overwritten text");
  });
  assert.equal(textarea.value, "Keep me");

  // 3. Keyboard shortcut toggle while finishing also starts a new recording immediately.
  fireEvent.pointerDown(button, { button: 0, pointerId: 34, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 34 });
  assert.equal(controls.getAttribute("data-dictation-phase"), "finishing");
  const connectsBeforeShortcut = fakeTransport.connectCount;
  fireEvent.keyDown(textarea, { key: "S", code: "KeyS", ctrlKey: true, shiftKey: true });
  await waitFor(() => {
    assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
  });
  assert.equal(fakeTransport.connectCount, connectsBeforeShortcut + 1);

  // 4a. Manual edit while finishing clears finishing + underline in the same React render and drops late refine.
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitPartial("edit me");
  });
  fireEvent.pointerDown(button, { button: 0, pointerId: 35, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 35 });
  assert.equal(controls.getAttribute("data-dictation-phase"), "finishing");
  assert.ok(screen.getByTestId("composer-voice-dictation-provisional-underline"));
  renders.length = 0;
  fireEvent.change(textarea, { target: { value: `${textarea.value}!` } });
  fireEvent.input(textarea);
  assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
  assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null);
  assert.ok(
    renders.every((r) => !(r.phase === "finishing" && !r.hasProvisional) && !(r.phase === "idle" && r.hasProvisional)),
    `manual edit must exit finishing and underline in the same render, got ${JSON.stringify(renders)}`,
  );
  await act(async () => {
    fakeTransport.emitFinished();
  });

  // 4b. Submitting while finishing clears finishing + underline in the same React render without blocking.
  fireEvent.pointerDown(button, { button: 0, pointerId: 38, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 38 });
  await waitFor(() => {
    assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
  });
  await act(async () => {
    fakeTransport.emitReady();
    fakeTransport.emitPartial("more");
  });
  fireEvent.pointerDown(button, { button: 0, pointerId: 39, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 39 });
  assert.equal(controls.getAttribute("data-dictation-phase"), "finishing");
  renders.length = 0;
  fireEvent.click(submitBtn);
  assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
  assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null);
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null);
  assert.ok(
    renders.every((r) => !(r.phase === "finishing" && !r.hasProvisional) && !(r.phase === "idle" && r.hasProvisional)),
    `submit must exit finishing and underline in the same render, got ${JSON.stringify(renders)}`,
  );
  assert.equal(textarea.value, "");

  // 5. Background timeout/error during finishing (before ready) exits finishing and surfaces the existing error banner.
  fireEvent.pointerDown(button, { button: 0, pointerId: 36, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 36 });
  await waitFor(() => {
    assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
  });
  fireEvent.pointerDown(button, { button: 0, pointerId: 37, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 37 });
  assert.equal(controls.getAttribute("data-dictation-phase"), "finishing");
  await act(async () => {
    fakeTransport.emitError({ code: "timeout" });
  });
  assert.equal(controls.getAttribute("data-dictation-phase"), "error");
  assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null);
  assert.ok(screen.getByTestId("composer-voice-dictation-error"));
});

test("prefers-reduced-motion renders static spinner ring and zh-CN announces 正在开启麦克风… / 正在整理…", () => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)",
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;

  try {
    const noop = () => undefined;
    const { rerender } = render(
      <IntlProvider locale="zh-CN" messages={zhCn}>
        <TooltipProvider>
          <ComposerVoiceDictationControls
            phase="starting"
            gestureMode="pending_hold"
            audioLevel={0}
            elapsedMs={0}
            onPointerDown={noop}
            onPointerUp={noop}
            onPointerCancel={noop}
            onClick={noop}
          />
        </TooltipProvider>
      </IntlProvider>,
    );

    const startingSpinner = screen.getByTestId("composer-voice-dictation-spinner");
    assert.equal(startingSpinner.getAttribute("data-reduced-motion"), "true");
    assert.doesNotMatch(startingSpinner.getAttribute("class") ?? "", /\banimate-spin\b/);
    assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
    assert.equal(screen.getByTestId("composer-voice-dictation-announcement").textContent, "正在开启麦克风…");

    rerender(
      <IntlProvider locale="zh-CN" messages={zhCn}>
        <TooltipProvider>
          <ComposerVoiceDictationControls
            phase="finishing"
            gestureMode="idle"
            audioLevel={0}
            elapsedMs={0}
            onPointerDown={noop}
            onPointerUp={noop}
            onPointerCancel={noop}
            onClick={noop}
          />
        </TooltipProvider>
      </IntlProvider>,
    );

    const finishingSpinner = screen.getByTestId("composer-voice-dictation-spinner");
    assert.equal(finishingSpinner.getAttribute("data-reduced-motion"), "true");
    assert.doesNotMatch(finishingSpinner.getAttribute("class") ?? "", /\banimate-spin\b/);
    assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
    assert.equal(screen.getByTestId("composer-voice-dictation-announcement").textContent, "正在整理…");
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});

test("parallel connect via useComposerVoiceDictation keeps #18057 starting spinner when WS ready precedes micReady and exits finishing on refine (#wg-live:#57)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport();
  let resolveMic!: (cap: VoiceDictationMicCapture) => void;
  const emitted: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  __setVoiceDictationTraceEmitterForTest((name, attrs) => {
    emitted.push({ name, attrs });
  });

  try {
    render(
      <HookHarness
        channelId={CHANNEL_ID}
        transport={fakeTransport.transport}
        parallelConnect={true}
        stopPostRollMs={0}
        startMic={() => new Promise<VoiceDictationMicCapture>((resolve) => { resolveMic = resolve; })}
      />,
      { wrapper: TestIntlProvider },
    );

    const controls = await screen.findByTestId("composer-voice-dictation-controls");
    const button = screen.getByTestId("composer-voice-dictation-button");

    fireEvent.pointerDown(button, { button: 0, pointerId: 91, isPrimary: true });
    fireEvent.pointerUp(button, { pointerId: 91 });
    await waitFor(() => {
      assert.equal(fakeTransport.connectCount, 1, "parallelConnect=true launches transport while startMic is pending");
    });

    // WS ready arrives before mic resolves: button MUST keep the neutral starting spinner (no yellow halo yet).
    await act(async () => {
      fakeTransport.emitReady();
    });
    assert.equal(controls.getAttribute("data-dictation-phase"), "starting");
    assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));
    assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);

    // Mic resolves -> enters listening with yellow disc and halo.
    await act(async () => {
      resolveMic({ flushAndStop: async () => undefined, stopImmediately: () => undefined });
    });
    await waitFor(() => {
      assert.equal(controls.getAttribute("data-dictation-phase"), "listening");
    });
    assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null);
    assert.ok(screen.getByTestId("composer-voice-dictation-halo"));

    await act(async () => {
      fakeTransport.emitPartial("Parallel UI test");
    });
    fireEvent.pointerDown(button, { button: 0, pointerId: 92, isPrimary: true });
    fireEvent.pointerUp(button, { pointerId: 92 });
    assert.equal(controls.getAttribute("data-dictation-phase"), "finishing");
    assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));

    await act(async () => {
      fakeTransport.emitFinal("Parallel UI test.");
      fakeTransport.emitFinished();
    });
    assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
    assert.ok(screen.queryByTestId("composer-voice-dictation-spinner") === null);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.attrs.connect_mode, "parallel");
    assert.equal(emitted[0]?.attrs.mic_failed_after_connect, false);
  } finally {
    __setVoiceDictationTraceEmitterForTest(null);
  }
});

test("MessageInput Option A conditional submit tail flush: micro-interaction, settled 0 ms, 700 ms cap, silent error, cancellations, batched empty-box failed-send restore, and pre-flush attachment guard (#wg-live:#71)", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });
  const fakeTransport = createFakeTransport({ manualFinish: true });
  const fakeMic = createFakeMicFactory();
  const outcomes: VoiceDictationOutcomeReport[] = [];
  __setVoiceDictationOutcomeSenderForTest((report) => outcomes.push(report));

  class TestSubmitFlushRuntime extends ComposerVoiceDictationRuntime {
    constructor(deps: VoiceDictationRuntimeDeps) {
      super({
        ...deps,
        minRecordingMs: 0,
        transport: deps.transport ?? fakeTransport.transport,
        startMic: deps.startMic ?? fakeMic.startMic,
      });
    }
  }

  __setVoiceDictationEngineLoaderForTest(async () => ({
    ComposerVoiceDictationRuntime: TestSubmitFlushRuntime,
    dictationWorkletUrl: "mock://worklet.js",
    prewarmVoiceDictationMic: async () => undefined,
    prewarmVoiceDictationOpus: async () => undefined,
    prewarmVoiceDictationReusable: async () => false,
  }));

  const sent: string[] = [];
  let failNextSend = false;
  const installSendMock = () => {
    useMessageStore.setState({
      drafts: {},
      channelMessages: { [CHANNEL_ID]: [], [OTHER_CHANNEL_ID]: [] },
      currentChannelId: CHANNEL_ID,
      messages: [],
      sendMessage: async (channelId: string, content: string, _a?: string[], _t?: boolean, _o?: string, randomId?: string): Promise<SendMessageResult> => {
        if (failNextSend) {
          failNextSend = false;
          throw new Error("network down");
        }
        sent.push(content);
        useMessageStore.getState().addMessage({
          id: `msg-${sent.length}`,
          channelId,
          randomId,
          seq: sent.length,
          content,
          createdAt: "2026-12-08T08:00:00.000Z",
          author: { id: "user-1", name: "user-1", displayName: "User 1" },
        } as unknown as Message);
        return { messageId: `msg-${sent.length}`, pendingMentionActions: [], unresolvedMentionHandles: [], deliveryWarnings: [] } as SendMessageResult;
      },
    } as never);
  };
  installSendMock();

  const startDictationOn = async (textarea: HTMLTextAreaElement) => {
    const mic = await screen.findByTestId("composer-voice-dictation-button");
    const prevConnects = fakeTransport.connectCount;
    textarea.focus();
    fireEvent.click(mic);
    await waitFor(() => assert.equal(fakeTransport.connectCount, prevConnects + 1));
    await act(async () => {
      fakeTransport.emitReady();
    });
    return mic;
  };

  try {
    const view = render(
      <MemoryRouter>
        <MessageInput channelId={CHANNEL_ID} channelName="#general" />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
    const textarea = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
    const sendBtn = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;

    // 1. In-flight provisional text -> short tail flush with compact Spinner + finishing tooltip, double-send blocked, newly arrived tail words sent.
    const mic = await startDictationOn(textarea);
    await act(async () => {
      fakeTransport.emitSessionMeta({ sessionId: "jti_msg_flush_1" });
      fakeTransport.emitSnapshot({ text: "你可以拿一下我的日", stableLen: 0 });
    });
    assert.equal(textarea.value, "你可以拿一下我的日");
    assert.ok(screen.getByTestId("composer-voice-dictation-halo"));
    assert.equal(sendBtn.getAttribute("aria-busy"), null);

    fireEvent.click(sendBtn);
    await waitFor(() => assert.equal(fakeTransport.finishCount, 1));
    assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null);
    assert.ok(screen.getByTestId("composer-voice-dictation-spinner"));
    assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "finishing");
    assert.equal(sendBtn.getAttribute("aria-busy"), "true");
    assert.equal(sendBtn.getAttribute("aria-disabled"), "true");
    assert.ok(sendBtn.querySelector("[role='presentation']"), "Send button renders compact Spinner");
    fireEvent.focus(sendBtn);
    await waitFor(() => assert.ok(screen.getByText("Finishing dictation…", { selector: "[data-slot='tooltip-content'], [role='tooltip'], div, span" })));
    assert.equal(sent.length, 0);
    assert.equal(fakeMic.getFlushCount(), 1, "skipPostRoll=true flushes mic immediately");

    // Re-entrancy guard: Enter during flush must not double-send.
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    assert.equal(sent.length, 0);
    assert.equal(sendBtn.getAttribute("aria-busy"), "true");

    await act(async () => {
      fakeTransport.emitSnapshot({ text: "你可以拿一下我的日志。", stableLen: 11 });
      fakeTransport.emitFinished();
    });
    await waitFor(() => assert.deepEqual(sent, ["你可以拿一下我的日志。"]));
    assert.equal(textarea.value, "");
    assert.equal(sendBtn.getAttribute("aria-busy"), null);
    assert.equal(mic.getAttribute("aria-pressed"), "false");
    assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "idle");
    await waitFor(() => assert.equal(outcomes.length, 1));
    assert.equal(outcomes[0]?.sessionId, "jti_msg_flush_1");
    assert.equal(outcomes[0]?.clientMetrics.abandoned, false);
    assert.equal(outcomes[0]?.clientMetrics.sentAsIs, true);

    // 2. Settled listening (> 600 ms since final, no provisional, no speech) -> 0 ms sync WYSIWYG without waiting on finish().
    await startDictationOn(textarea);
    await act(async () => { fakeTransport.emitFinal("Already settled", 1); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
    const finishBeforeSettled = fakeTransport.finishCount;
    const stopBeforeSettled = fakeMic.getStopCount();
    fireEvent.click(sendBtn);
    await waitFor(() => assert.deepEqual(sent, ["你可以拿一下我的日志。", "Already settled"]));
    assert.equal(fakeTransport.finishCount, finishBeforeSettled, "settled listening skips finish() wait");
    assert.equal(fakeMic.getStopCount(), stopBeforeSettled + 1);
    assert.equal(sendBtn.getAttribute("aria-busy"), null);

    // 3. 700 ms hard cap keeps arrived raw tail words and drops slow refine.
    await startDictationOn(textarea);
    await act(async () => { fakeTransport.emitSnapshot({ text: "Draft", stableLen: 0 }); });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), "true"));
    await act(async () => { fakeTransport.emitSnapshot({ text: "Draft tail", stableLen: 10 }); });
    assert.equal(sent.length, 2);
    await waitFor(() => assert.deepEqual(sent, ["你可以拿一下我的日志。", "Already settled", "Draft tail"]), { timeout: 1500 });
    assert.equal(sendBtn.getAttribute("aria-busy"), null);
    assert.equal(textarea.value, "");
    await act(async () => { fakeTransport.emitSnapshot({ text: "Draft tail refined!", stableLen: 19, refined: true }); });
    assert.equal(textarea.value, "", "late refine after 700 ms cap must not repopulate composer");

    // 4. Transport error during flush sends visible text immediately with NO error banner.
    await startDictationOn(textarea);
    await act(async () => { fakeTransport.emitPartial("Before drop"); });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), "true"));
    await act(async () => { fakeTransport.emitError({ code: "connection_lost" }); });
    await waitFor(() => assert.deepEqual(sent, ["你可以拿一下我的日志。", "Already settled", "Draft tail", "Before drop"]));
    assert.ok(screen.queryByTestId("composer-voice-dictation-error") === null);

    // 5. Empty-box batched tail + done resets contentRef.current so failed send restores straight into empty composer (no FailedSendAsideBanner).
    await startDictationOn(textarea);
    await act(async () => { fakeMic.emitRms(0.05); });
    failNextSend = true;
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), "true"));
    await act(async () => {
      fakeTransport.emitFinal("Batched word", 2);
      fakeTransport.emitFinished();
    });
    await waitFor(() => assert.equal(textarea.value, "Batched word"));
    assert.ok(screen.queryByTestId("failed-send-aside-banner") === null, "failed send restores directly into empty composer");
    fireEvent.change(textarea, { target: { value: "" } });

    // 6. Cancellations: Esc, Mic click, manual edit, channel switch, and unmount keep text safe and never send.
    await startDictationOn(textarea);
    await act(async () => { fakeTransport.emitPartial("Stay on Esc"); });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), "true"));
    fireEvent.keyDown(textarea, { key: "Escape", code: "Escape" });
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), null));
    assert.equal(sent.length, 4);
    assert.equal(textarea.value, "Stay on Esc");
    fireEvent.change(textarea, { target: { value: "" } });

    await startDictationOn(textarea);
    await act(async () => { fakeTransport.emitPartial("Stay on Mic"); });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), "true"));
    fireEvent.click(mic);
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), null));
    assert.equal(sent.length, 4);
    assert.equal(textarea.value, "Stay on Mic");
    fireEvent.keyDown(textarea, { key: "Escape", code: "Escape" });
    fireEvent.change(textarea, { target: { value: "" } });

    await startDictationOn(textarea);
    await act(async () => { fakeTransport.emitPartial("Stay on edit"); });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), "true"));
    fireEvent.change(textarea, { target: { value: "Stay on edit!" } });
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), null));
    assert.equal(sent.length, 4);
    assert.equal(textarea.value, "Stay on edit!");
    fireEvent.change(textarea, { target: { value: "" } });

    // 7. Blocking attachment (`error`) rejects submit BEFORE flushing dictation so active mic stays live.
    const errKey = getDraftPendingFilesKey(getDraftPendingFilesAuthScope("user-1"), OTHER_CHANNEL_ID);
    saveDraftPendingFiles(errKey, [{
      id: "pf-err-1",
      file: new File(["x"], "broken.txt", { type: "text/plain" }),
      preview: null,
      uploadStatus: "error",
      uploadProgress: 0,
      uploadClientRequestId: "req-err-1",
      uploadError: "Upload failed",
    }]);
    view.rerender(
      <MemoryRouter>
        <MessageInput channelId={OTHER_CHANNEL_ID} channelName="#other" />
      </MemoryRouter>,
    );
    const textareaErr = screen.getByPlaceholderText("Message #other") as HTMLTextAreaElement;
    await startDictationOn(textareaErr);
    await act(async () => { fakeTransport.emitPartial("Keep dictating"); });
    const finishesBeforeBlocked = fakeTransport.finishCount;
    fireEvent.keyDown(textareaErr, { key: "Enter", code: "Enter" });
    await act(async () => {});
    assert.equal(fakeTransport.finishCount, finishesBeforeBlocked, "blocking attachment must not stop or flush active dictation");
    assert.equal(screen.getByTestId("composer-voice-dictation-controls").getAttribute("data-dictation-phase"), "listening");
    assert.equal(sent.length, 4);
    fireEvent.keyDown(textareaErr, { key: "Escape", code: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Remove broken.txt" }));
    clearDraftPendingFilesForTests(OTHER_CHANNEL_ID);

    view.rerender(
      <MemoryRouter>
        <MessageInput channelId={CHANNEL_ID} channelName="#general" />
      </MemoryRouter>,
    );
    const textareaBack = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
    await startDictationOn(textareaBack);
    await act(async () => { fakeTransport.emitPartial("Switch channel"); });
    fireEvent.keyDown(textareaBack, { key: "Enter", code: "Enter" });
    await waitFor(() => assert.equal(screen.getByRole("button", { name: "Send" }).getAttribute("aria-busy"), "true"));
    view.rerender(
      <MemoryRouter>
        <MessageInput channelId={OTHER_CHANNEL_ID} channelName="#other" />
      </MemoryRouter>,
    );
    await waitFor(() => assert.equal(screen.getByRole("button", { name: "Send" }).getAttribute("aria-busy"), null));
    assert.equal(sent.length, 4);

    const textareaB = screen.getByPlaceholderText("Message #other") as HTMLTextAreaElement;
    await startDictationOn(textareaB);
    await act(async () => { fakeTransport.emitPartial("Unmount flush"); });
    fireEvent.keyDown(textareaB, { key: "Enter", code: "Enter" });
    await waitFor(() => assert.equal(screen.getByRole("button", { name: "Send" }).getAttribute("aria-busy"), "true"));
    view.unmount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.equal(sent.length, 4);
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
    __setVoiceDictationOutcomeSenderForTest(null);
  }
});

// ---------------------------------------------------------------------------
// Narrowed reusable-permit prewarm behavior (#wg-live:#69)
// ---------------------------------------------------------------------------
const PREWARM_SERVER_ID = "server-prewarm-1";
const PREWARM_USER_ID = "user-prewarm-1";
const PREWARM_SCOPE_KEY = buildVoiceDictationReusableScopeKey(PREWARM_SERVER_ID, PREWARM_USER_ID);

class PrewarmFakeWs implements DictationWebSocketLike {
  readonly url: string;
  readonly protocols: string | string[] | undefined;
  readyState = 0;
  binaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: Array<string | ArrayBuffer> = [];

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
  }

  open() {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }
  receive(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
  sentJson(): Array<Record<string, unknown>> {
    return this.sent
      .filter((item): item is string => typeof item === "string")
      .map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

function makePrewarmReusablePermit(token = "hv2.k1.narrow_prewarm_tok.sig"): DictationV2Permit {
  const ttlMs = 3_600_000;
  return {
    version: 2,
    mode: "ws",
    reusable: true,
    ttlMs,
    permit: token,
    url: "wss://live.holt.test/v1/stream",
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    maxDurationSeconds: 600,
    traceId: "11112222333344445555666677778888",
    streamUrlSource: "internal",
    clientPolicy: {
      connectTimeoutMs: 10_000,
      stopDrainTimeoutMs: 10_500,
      stopPostRollMs: 0,
      preReadyBufferMs: 10_000,
      quotaWarning: "none",
      audioCodecs: ["pcm16"],
      httpFallback: false,
      reusablePermit: true,
    },
  };
}

function createMemoryUsageStorage(): VoiceDictationUsageStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

function seedPrewarmStores(reusableEnabled = true) {
  api.get = withUploadCapability((async () => ({ data: { agents: [], humans: [] } })) as typeof api.get);
  api.post = (async (url: string, body?: unknown) => {
    if (url === "/feature-flags/evaluate") {
      const keys = (body as { keys?: string[] } | undefined)?.keys ?? [];
      return {
        data: {
          evaluations: keys.map((key) => ({
            key,
            enabled: key === VOICE_DICTATION_FEATURE_FLAG_KEY
              ? true
              : key === VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY
                ? reusableEnabled
                : false,
          })),
        },
      };
    }
    throw new Error(`unexpected POST ${url}`);
  }) as typeof api.post;
  useAuthStore.setState({
    user: { id: PREWARM_USER_ID, email: "u@example.com", name: PREWARM_USER_ID, displayName: "User" },
  } as never);
  useServerStore.setState({
    current: { id: PREWARM_SERVER_ID, name: "Server", slug: "server", ownerId: PREWARM_USER_ID, role: "member", plan: "free" },
    servers: [{ id: PREWARM_SERVER_ID, name: "Server", slug: "server", ownerId: PREWARM_USER_ID, role: "member", plan: "free" }],
    members: [],
  } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: PREWARM_SERVER_ID, name: "general", type: "channel", archived: false }],
    dmChannels: [],
  } as never);
  setServerFeatureFlagForTests(PREWARM_SERVER_ID, VOICE_DICTATION_FEATURE_FLAG_KEY, true);
  setServerFeatureFlagForTests(PREWARM_SERVER_ID, VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY, reusableEnabled);
}

function PrewarmHarness({
  requestPermit,
  startMic,
  reusablePool,
  createWebSocket,
  parallelConnect,
  usageStorage,
}: {
  requestPermit?: VoiceDictationControllerDeps["requestPermit"];
  startMic?: (opts: StartVoiceDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  reusablePool?: VoiceDictationControllerDeps["reusablePool"];
  createWebSocket?: VoiceDictationControllerDeps["createWebSocket"];
  parallelConnect?: boolean | "auto";
  usageStorage?: VoiceDictationUsageStorageLike | null;
}) {
  const [value, setValue] = useState("");
  const valueRef = useRef("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const getValue = useCallback(() => textareaRef.current?.value ?? valueRef.current, []);
  const syncComposerValue = useCallback((nextValue: string) => {
    valueRef.current = nextValue;
    setValue(nextValue);
  }, []);

  const dictation = useComposerVoiceDictation({
    channelId: CHANNEL_ID,
    fieldRef: fieldRefOf(textareaRef),
    getValue,
    syncComposerValue,
    requestPermit,
    startMic,
    reusablePool,
    createWebSocket,
    opusEnv: null,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    parallelConnect,
    usageStorage,
  });

  return (
    <div>
      <textarea
        ref={textareaRef}
        data-testid="prewarm-textarea"
        value={value}
        onChange={(e) => {
          valueRef.current = e.target.value;
          setValue(e.target.value);
        }}
        onKeyDown={(e) => {
          dictation.handleKeyDown(e);
        }}
      />
      {dictation.enabled ? <ComposerVoiceDictationControls {...dictation.controlProps} /> : null}
    </div>
  );
}

test("idle prewarm gates reusable permit + warm WS on local usage marker while keeping zero-network local mic/opus prewarm (#wg-live:#69)", async () => {
  installFakeMicApis();
  seedPrewarmStores(true);
  const realEngine = await import("../voiceDictationEngine");

  // 1. Real afterFirstScreen + whenIdle path, never-used browser:
  //    local mic & opus prewarm still run, while reusable permit prewarm is NOT called.
  {
    __resetDeferredUiForTest();
    armFirstScreenGate();
    const usageStorage = createMemoryUsageStorage();
    let micCalls = 0;
    let opusCalls = 0;
    let reusableCalls = 0;
    __setVoiceDictationEngineLoaderForTest(async () => ({
      ...realEngine,
      prewarmVoiceDictationMic: async () => { micCalls += 1; },
      prewarmVoiceDictationOpus: async () => { opusCalls += 1; },
      prewarmVoiceDictationReusable: async () => { reusableCalls += 1; return true; },
    }));

    const view = render(<PrewarmHarness usageStorage={usageStorage} />, { wrapper: TestIntlProvider });
    openFirstScreenGate();
    await waitFor(() => {
      assert.equal(micCalls, 1);
      assert.equal(opusCalls, 1);
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(reusableCalls, 0, "never-used idle mount must NOT trigger reusable permit/WS prewarm");
    view.unmount();
  }

  // 2. Real afterFirstScreen + whenIdle path, returning browser (`raft:voice-dictation:used:v1 = "1"`):
  //    automatic idle reusable permit + warm WS prewarm runs as before.
  {
    __resetDeferredUiForTest();
    armFirstScreenGate();
    const usageStorage = createMemoryUsageStorage();
    markVoiceDictationUsed(usageStorage);
    const reusableTargets: Array<{ serverId: string; userId: string }> = [];
    __setVoiceDictationEngineLoaderForTest(async () => ({
      ...realEngine,
      prewarmVoiceDictationMic: async () => undefined,
      prewarmVoiceDictationOpus: async () => undefined,
      prewarmVoiceDictationReusable: async (params) => {
        reusableTargets.push({ serverId: params.serverId, userId: params.userId });
        return true;
      },
    }));

    const view = render(<PrewarmHarness usageStorage={usageStorage} />, { wrapper: TestIntlProvider });
    openFirstScreenGate();
    await waitFor(() => {
      assert.deepEqual(reusableTargets, [{ serverId: PREWARM_SERVER_ID, userId: PREWARM_USER_ID }]);
    });
    view.unmount();
  }

  // 3. End-to-end pool verification with DI overrides: never-used = 0 permits & 0 WS; returning = 1 permit & 1 warm WS.
  {
    __setVoiceDictationEngineLoaderForTest(null);
    const sockets: PrewarmFakeWs[] = [];
    const permitRequests: DictationPermitRequestParams[] = [];
    const pool = createDictationReusablePool({
      createWebSocket: (url, protocols) => {
        const ws = new PrewarmFakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });
    const requestPermit = async (params: DictationPermitRequestParams): Promise<DictationPermit> => {
      permitRequests.push(params);
      return makePrewarmReusablePermit();
    };
    const fakeMic = async (): Promise<VoiceDictationMicCapture> => ({
      flushAndStop: async () => undefined,
      stopImmediately: () => undefined,
    });

    const unusedStorage = createMemoryUsageStorage();
    const first = render(
      <PrewarmHarness
        requestPermit={requestPermit}
        startMic={fakeMic}
        reusablePool={pool}
        usageStorage={unusedStorage}
      />,
      { wrapper: TestIntlProvider },
    );
    await screen.findByTestId("composer-voice-dictation-button");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(permitRequests.length, 0, "never-used mount must issue 0 /permits");
    assert.equal(sockets.length, 0, "never-used mount must dial 0 warm WebSockets");
    assert.equal(pool.hasCachedPermit(PREWARM_SCOPE_KEY), false);
    assert.equal(pool.hasWarmStream(PREWARM_SCOPE_KEY), false);
    first.unmount();

    const returningStorage = createMemoryUsageStorage();
    markVoiceDictationUsed(returningStorage);
    const second = render(
      <PrewarmHarness
        requestPermit={requestPermit}
        startMic={fakeMic}
        reusablePool={pool}
        usageStorage={returningStorage}
      />,
      { wrapper: TestIntlProvider },
    );
    await waitFor(() => {
      assert.equal(permitRequests.length, 1);
      assert.equal(sockets.length, 1);
    });
    assert.equal(permitRequests[0]?.version, 2);
    assert.equal(permitRequests[0]?.reusable, true);
    assert.deepEqual(sockets[0]?.protocols, ["bearer.hv2.k1.narrow_prewarm_tok.sig"]);
    second.unmount();
    pool.clearAll();
  }
});

test("first-time desktop hover (onPointerEnter) and keyboard/touch focus (onFocus) prewarm reusable permit + warm WS without setting usage marker (#wg-live:#69)", async () => {
  installFakeMicApis();
  seedPrewarmStores(true);

  const runInteractionTrigger = async (trigger: "hover" | "focus") => {
    const sockets: PrewarmFakeWs[] = [];
    const permitRequests: DictationPermitRequestParams[] = [];
    const pool = createDictationReusablePool({
      createWebSocket: (url, protocols) => {
        const ws = new PrewarmFakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });
    const usageStorage = createMemoryUsageStorage();
    const view = render(
      <PrewarmHarness
        requestPermit={async (params) => {
          permitRequests.push(params);
          return makePrewarmReusablePermit(`hv2.k1.${trigger}_tok.sig`);
        }}
        startMic={async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined })}
        reusablePool={pool}
        usageStorage={usageStorage}
      />,
      { wrapper: TestIntlProvider },
    );

    const button = await screen.findByTestId("composer-voice-dictation-button");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(permitRequests.length, 0);
    assert.equal(sockets.length, 0);

    if (trigger === "hover") {
      fireEvent.pointerEnter(button);
    } else {
      fireEvent.focus(button);
    }

    await waitFor(() => {
      assert.equal(permitRequests.length, 1, `${trigger} must immediately mint reusable permit`);
      assert.equal(sockets.length, 1, `${trigger} must immediately open warm WS`);
    });
    assert.equal(permitRequests[0]?.reusable, true);
    assert.deepEqual(sockets[0]?.protocols, [`bearer.hv2.k1.${trigger}_tok.sig`]);
    assert.equal(
      hasUsedVoiceDictation(usageStorage),
      false,
      `${trigger} alone must NOT persist the used marker until dictation is initiated`,
    );

    view.unmount();
    pool.clearAll();
  };

  await runInteractionTrigger("hover");
  await runInteractionTrigger("focus");

  // Also verify focus works while first-screen gate is still armed (real non-DI path).
  const realEngine = await import("../voiceDictationEngine");
  __resetDeferredUiForTest();
  armFirstScreenGate();
  let reusableCalls = 0;
  let micCalls = 0;
  __setVoiceDictationEngineLoaderForTest(async () => ({
    ...realEngine,
    prewarmVoiceDictationMic: async () => { micCalls += 1; },
    prewarmVoiceDictationOpus: async () => undefined,
    prewarmVoiceDictationReusable: async () => { reusableCalls += 1; return true; },
  }));

  const gatedStorage = createMemoryUsageStorage();
  const gatedView = render(<PrewarmHarness usageStorage={gatedStorage} />, { wrapper: TestIntlProvider });
  const gatedButton = await screen.findByTestId("composer-voice-dictation-button");
  assert.equal(reusableCalls, 0);
  fireEvent.focus(gatedButton);
  await waitFor(() => {
    assert.equal(micCalls, 1);
    assert.equal(reusableCalls, 1);
  });
  assert.equal(hasUsedVoiceDictation(gatedStorage), false);
  gatedView.unmount();
});

test("first-time touch press without hover marks local usage, warms v3 reusable permit + warm WS during mic permission wait, and stays single-permit with zero single-use fallback (#wg-live:#69)", async () => {
  installFakeMicApis();
  seedPrewarmStores(true);

  const sockets: PrewarmFakeWs[] = [];
  const permitRequests: DictationPermitRequestParams[] = [];
  const pool = createDictationReusablePool({
    createWebSocket: (url, protocols) => {
      const ws = new PrewarmFakeWs(url, protocols);
      sockets.push(ws);
      return ws;
    },
  });
  const usageStorage = createMemoryUsageStorage();

  let resolveMic!: (cap: VoiceDictationMicCapture) => void;
  const view = render(
    <PrewarmHarness
      requestPermit={async (params) => {
        permitRequests.push(params);
        return makePrewarmReusablePermit("hv2.k1.touch_first_press.sig");
      }}
      startMic={() => new Promise<VoiceDictationMicCapture>((resolve) => {
        resolveMic = resolve;
      })}
      reusablePool={pool}
      createWebSocket={(url, protocols) => {
        const ws = new PrewarmFakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      }}
      parallelConnect={false}
      usageStorage={usageStorage}
    />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  const textarea = screen.getByTestId("prewarm-textarea") as HTMLTextAreaElement;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(permitRequests.length, 0, "idle mount before touch press issues 0 permits");

  // Non-primary / right-click must NOT mark used or prewarm.
  fireEvent.pointerDown(button, { button: 2, pointerId: 1, isPrimary: true });
  fireEvent.pointerDown(button, { button: 0, pointerId: 2, isPrimary: false });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(hasUsedVoiceDictation(usageStorage), false);
  assert.equal(permitRequests.length, 0);

  // First-time touch press (NO prior pointerEnter / focus):
  fireEvent.pointerDown(button, { button: 0, pointerId: 11, isPrimary: true, pointerType: "touch" });
  fireEvent.pointerUp(button, { pointerId: 11 });

  // 1. Local usage marker is recorded immediately so future loads get idle prewarm.
  assert.equal(hasUsedVoiceDictation(usageStorage), true);
  assert.equal(usageStorage.map.get(VOICE_DICTATION_USED_STORAGE_KEY), "1");

  // 2. While startMic is STILL pending (simulating browser mic permission prompt),
  //    v3 reusable permit + warm WS warm immediately in parallel!
  await waitFor(() => {
    assert.equal(permitRequests.length, 1);
    assert.equal(sockets.length, 1);
  });
  assert.equal(permitRequests[0]?.version, 2);
  assert.equal(permitRequests[0]?.reusable, true);
  assert.deepEqual(sockets[0]?.protocols, ["bearer.hv2.k1.touch_first_press.sig"]);
  sockets[0]!.open();

  // 3. User taps "Allow" on mic permission prompt: consumes already-open warm WS with 0 extra permits.
  await act(async () => {
    resolveMic({
      reusedWarmContext: false,
      flushAndStop: async () => undefined,
      stopImmediately: () => undefined,
    });
  });

  await waitFor(() => {
    assert.ok(sockets[0]!.sentJson().some((frame) => frame.deck === "start" && frame.v === 2));
  });
  await act(async () => {
    sockets[0]!.receive({ deck: "ready", session_id: "touch_v3_sess_1", trace_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    sockets[0]!.receive({ deck: "text", text: "Hello touch", stable_len: 11 });
  });
  assert.equal(textarea.value, "Hello touch");

  // Post-start warm refill reuses the cached 1h token (still 1 permit total, 0 single-use fallback).
  assert.equal(permitRequests.length, 1, "must keep a single reusable permit with zero fallback or duplicate mint");
  assert.equal(sockets.length, 2, "sockets[0] active warm hit + sockets[1] warm refill");

  // Stop tap must NOT trigger any extra permit mint.
  fireEvent.pointerDown(button, { button: 0, pointerId: 12, isPrimary: true, pointerType: "touch" });
  fireEvent.pointerUp(button, { pointerId: 12 });
  await act(async () => {
    sockets[0]!.receive({ deck: "done" });
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(permitRequests.length, 1);

  view.unmount();
  pool.clearAll();

  // 4. Subsequent page load / fresh tab with the same usageStorage now automatically idle-prewarms.
  const reloadSockets: PrewarmFakeWs[] = [];
  const reloadPermits: DictationPermitRequestParams[] = [];
  const reloadPool = createDictationReusablePool({
    createWebSocket: (url, protocols) => {
      const ws = new PrewarmFakeWs(url, protocols);
      reloadSockets.push(ws);
      return ws;
    },
  });
  const reloadView = render(
    <PrewarmHarness
      requestPermit={async (params) => {
        reloadPermits.push(params);
        return makePrewarmReusablePermit("hv2.k1.returning_reload.sig");
      }}
      startMic={async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined })}
      reusablePool={reloadPool}
      usageStorage={usageStorage}
    />,
    { wrapper: TestIntlProvider },
  );
  await waitFor(() => {
    assert.equal(reloadPermits.length, 1, "subsequent load after first-time press must idle-prewarm");
    assert.equal(reloadSockets.length, 1);
  });
  assert.equal(reloadPermits[0]?.reusable, true);
  reloadView.unmount();
  reloadPool.clearAll();
});

test("concurrent press prewarm + parallel start() deduplicates into a single /permits request via pool.inFlightPermit (#wg-live:#69)", async () => {
  installFakeMicApis();
  seedPrewarmStores(true);

  const sockets: PrewarmFakeWs[] = [];
  const permitRequests: DictationPermitRequestParams[] = [];
  let resolvePermit!: (permit: DictationPermit) => void;
  const pool = createDictationReusablePool({
    createWebSocket: (url, protocols) => {
      const ws = new PrewarmFakeWs(url, protocols);
      sockets.push(ws);
      return ws;
    },
  });
  const usageStorage = createMemoryUsageStorage();

  const view = render(
    <PrewarmHarness
      requestPermit={(params) => {
        permitRequests.push(params);
        return new Promise<DictationPermit>((resolve) => {
          resolvePermit = resolve;
        });
      }}
      startMic={async () => ({
        reusedWarmContext: true,
        flushAndStop: async () => undefined,
        stopImmediately: () => undefined,
      })}
      reusablePool={pool}
      createWebSocket={(url, protocols) => {
        const ws = new PrewarmFakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      }}
      parallelConnect={true}
      usageStorage={usageStorage}
    />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(permitRequests.length, 0);

  // First-time press with parallelConnect=true: both start() (`acquireReusablePermit`)
  // and press-time `host.prewarm(false, reusablePrewarmTarget)` execute in the same tick.
  fireEvent.pointerDown(button, { button: 0, pointerId: 21, isPrimary: true, pointerType: "touch" });
  fireEvent.pointerUp(button, { pointerId: 21 });

  await waitFor(() => {
    assert.equal(permitRequests.length, 1);
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    permitRequests.length,
    1,
    "concurrent start() and press prewarm must deduplicate into ONE /permits request",
  );
  assert.equal(permitRequests[0]?.reusable, true);

  await act(async () => {
    resolvePermit(makePrewarmReusablePermit("hv2.k1.dedup_tok.sig"));
  });

  await waitFor(() => {
    assert.ok(sockets.length >= 1);
    assert.ok(sockets.every((ws) => ws.protocols?.[0] === "bearer.hv2.k1.dedup_tok.sig"));
  });
  assert.equal(permitRequests.length, 1);

  view.unmount();
  pool.clearAll();
});

test("keyboard shortcut (handleKeyDown) and keyboard click (onClick) mark usage and warm reusable permit on never-used pages (#wg-live:#69)", async () => {
  installFakeMicApis();
  seedPrewarmStores(true);

  // 1. Keyboard shortcut while focused in textarea (never hovered or focused mic button)
  {
    const sockets: PrewarmFakeWs[] = [];
    const permitRequests: DictationPermitRequestParams[] = [];
    const pool = createDictationReusablePool({
      createWebSocket: (url, protocols) => {
        const ws = new PrewarmFakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });
    const usageStorage = createMemoryUsageStorage();
    const view = render(
      <PrewarmHarness
        requestPermit={async (params) => {
          permitRequests.push(params);
          return makePrewarmReusablePermit("hv2.k1.shortcut_tok.sig");
        }}
        startMic={() => new Promise<VoiceDictationMicCapture>(() => undefined)}
        reusablePool={pool}
        parallelConnect={false}
        usageStorage={usageStorage}
      />,
      { wrapper: TestIntlProvider },
    );

    const textarea = await screen.findByTestId("prewarm-textarea");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(permitRequests.length, 0);

    fireEvent.keyDown(textarea, { key: "S", code: "KeyS", ctrlKey: true, shiftKey: true });
    assert.equal(hasUsedVoiceDictation(usageStorage), true);
    await waitFor(() => {
      assert.equal(permitRequests.length, 1);
      assert.equal(sockets.length, 1);
    });
    assert.equal(permitRequests[0]?.reusable, true);
    view.unmount();
    pool.clearAll();
  }

  // 2. Keyboard activation (`click` with `detail: 0`) on mic button
  {
    const sockets: PrewarmFakeWs[] = [];
    const permitRequests: DictationPermitRequestParams[] = [];
    const pool = createDictationReusablePool({
      createWebSocket: (url, protocols) => {
        const ws = new PrewarmFakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });
    const usageStorage = createMemoryUsageStorage();
    const view = render(
      <PrewarmHarness
        requestPermit={async (params) => {
          permitRequests.push(params);
          return makePrewarmReusablePermit("hv2.k1.kb_click_tok.sig");
        }}
        startMic={() => new Promise<VoiceDictationMicCapture>(() => undefined)}
        reusablePool={pool}
        parallelConnect={false}
        usageStorage={usageStorage}
      />,
      { wrapper: TestIntlProvider },
    );

    const button = await screen.findByTestId("composer-voice-dictation-button");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(permitRequests.length, 0);

    fireEvent.click(button, { detail: 0 });
    assert.equal(hasUsedVoiceDictation(usageStorage), true);
    await waitFor(() => {
      assert.equal(permitRequests.length, 1);
      assert.equal(sockets.length, 1);
    });
    assert.equal(permitRequests[0]?.reusable, true);
    view.unmount();
    pool.clearAll();
  }
});

test("first-time touch press before engine chunk finishes loading still warms reusable permit on chunk resolve (#wg-live:#69)", async () => {
  installFakeMicApis();
  seedPrewarmStores(true);
  const realEngine = await import("../voiceDictationEngine");

  let resolveEngine!: (mod: typeof realEngine) => void;
  __setVoiceDictationEngineLoaderForTest(() => new Promise((resolve) => {
    resolveEngine = resolve;
  }));

  const sockets: PrewarmFakeWs[] = [];
  const permitRequests: DictationPermitRequestParams[] = [];
  const pool = createDictationReusablePool({
    createWebSocket: (url, protocols) => {
      const ws = new PrewarmFakeWs(url, protocols);
      sockets.push(ws);
      return ws;
    },
  });
  const usageStorage = createMemoryUsageStorage();

  const view = render(
    <PrewarmHarness
      requestPermit={async (params) => {
        permitRequests.push(params);
        return makePrewarmReusablePermit("hv2.k1.deferred_chunk_tok.sig");
      }}
      startMic={() => new Promise<VoiceDictationMicCapture>(() => undefined)}
      reusablePool={pool}
      parallelConnect={false}
      usageStorage={usageStorage}
    />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.pointerDown(button, { button: 0, pointerId: 31, isPrimary: true, pointerType: "touch" });
  fireEvent.pointerUp(button, { pointerId: 31 });
  assert.equal(hasUsedVoiceDictation(usageStorage), true);

  resolveEngine(realEngine);

  await waitFor(() => {
    assert.equal(permitRequests.length, 1);
    assert.equal(sockets.length, 1);
  });
  assert.equal(permitRequests[0]?.reusable, true);
  assert.deepEqual(sockets[0]?.protocols, ["bearer.hv2.k1.deferred_chunk_tok.sig"]);

  view.unmount();
  pool.clearAll();
});

test("unavailable or throwing localStorage degrades cleanly: 0 idle permits, press still runs v3 reusable path (#wg-live:#69)", async () => {
  installFakeMicApis();
  seedPrewarmStores(true);

  const throwingStorage: VoiceDictationUsageStorageLike = {
    getItem: () => { throw new Error("SecurityError: storage blocked"); },
    setItem: () => { throw new Error("QuotaExceededError: private mode"); },
    removeItem: () => { throw new Error("SecurityError: storage blocked"); },
  };

  for (const storage of [null, throwingStorage] as const) {
    const sockets: PrewarmFakeWs[] = [];
    const permitRequests: DictationPermitRequestParams[] = [];
    const pool = createDictationReusablePool({
      createWebSocket: (url, protocols) => {
        const ws = new PrewarmFakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });
    let resolveMic!: (cap: VoiceDictationMicCapture) => void;

    const view = render(
      <PrewarmHarness
        requestPermit={async (params) => {
          permitRequests.push(params);
          return makePrewarmReusablePermit("hv2.k1.private_mode_tok.sig");
        }}
        startMic={() => new Promise<VoiceDictationMicCapture>((resolve) => {
          resolveMic = resolve;
        })}
        reusablePool={pool}
        createWebSocket={(url, protocols) => {
          const ws = new PrewarmFakeWs(url, protocols);
          sockets.push(ws);
          return ws;
        }}
        parallelConnect={false}
        usageStorage={storage}
      />,
      { wrapper: TestIntlProvider },
    );

    const button = await screen.findByTestId("composer-voice-dictation-button");
    const textarea = screen.getByTestId("prewarm-textarea") as HTMLTextAreaElement;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(permitRequests.length, 0, "private/unavailable storage must treat browser as never-used on idle");
    assert.equal(sockets.length, 0);

    fireEvent.pointerDown(button, { button: 0, pointerId: 41, isPrimary: true, pointerType: "touch" });
    fireEvent.pointerUp(button, { pointerId: 41 });

    await waitFor(() => {
      assert.equal(permitRequests.length, 1);
      assert.equal(sockets.length, 1);
    });
    assert.equal(permitRequests[0]?.reusable, true);
    sockets[0]!.open();

    await act(async () => {
      resolveMic({ flushAndStop: async () => undefined, stopImmediately: () => undefined });
    });
    await waitFor(() => {
      assert.ok(sockets[0]!.sentJson().some((frame) => frame.deck === "start" && frame.v === 2));
    });
    await act(async () => {
      sockets[0]!.receive({ deck: "ready", session_id: "priv_v3_sess", trace_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
      sockets[0]!.receive({ deck: "text", text: "Private mode ok", stable_len: 15 });
    });
    assert.equal(textarea.value, "Private mode ok");
    assert.equal(permitRequests.length, 1);

    view.unmount();
    pool.clearAll();
  }
});

test("quota-exhausted disabled mic button ignores hover and focus prewarm (#wg-live:#69)", async () => {
  installFakeMicApis();
  seedPrewarmStores(true);

  let hoverCalls = 0;
  let focusCalls = 0;
  const noop = () => undefined;
  const view = render(
    <ComposerVoiceDictationControls
      phase="idle"
      gestureMode="idle"
      audioLevel={0}
      elapsedMs={0}
      quotaExhausted={true}
      quotaResetsAt="2026-12-09T00:00:00.000Z"
      onPointerEnter={() => { hoverCalls += 1; }}
      onFocus={() => { focusCalls += 1; }}
      onPointerDown={noop}
      onPointerUp={noop}
      onPointerCancel={noop}
      onClick={noop}
    />,
    { wrapper: TestIntlProvider },
  );

  const button = await screen.findByTestId("composer-voice-dictation-button");
  fireEvent.pointerEnter(button);
  fireEvent.focus(button);
  assert.equal(hoverCalls, 0);
  assert.equal(focusCalls, 0);
  view.unmount();
});
