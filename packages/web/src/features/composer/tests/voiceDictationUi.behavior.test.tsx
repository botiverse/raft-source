import assert from "node:assert/strict";
import { AxiosError, AxiosHeaders } from "axios";
import "../../../../tests/helpers/domSetup";
import { StrictMode, useCallback, useRef, useState } from "react";
import type { RefObject } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import api from "../../../api/client";
import { useAuthStore } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import { useMessageStore } from "../../../store/messageStore";
import type { SendMessageResult } from "../../../store/messageStore";
import type { VoiceDictationFeedbackRequest } from "@botiverse/raft-shared";
import {
  resetServerFeatureFlagsForTests,
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_FEEDBACK_SAMPLE_FLAG_KEY,
} from "../../../store/serverFeatureFlags";
import { resetPrivacyModeForTests, setPrivacyMode } from "../../../store/privacyMode";
import { useServerStore } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { resetUploadCapability, withUploadCapability } from "../../../../tests/helpers/uploadCapability";
import { clearDraftPendingFilesForTests, clearFailedSendMentionsForTests } from "../draftPendingFilesCache";
import { ComposerVoiceDictationComposingOverlay } from "../ComposerVoiceDictationComposingOverlay";
import { ComposerVoiceDictationControls } from "../ComposerVoiceDictationControls";
import { ComposerVoiceDictationNotice } from "../ComposerVoiceDictationNotice";
import { createDirectVoiceDictationTransport } from "../voiceDictationDirectTransport";
import type { VoiceDictationV2PermitIssued, VoiceDictationWebSocketLike } from "../voiceDictationDirectTransport";
import { MessageInput } from "../MessageInput";
import { __setVoiceDictationEngineLoaderForTest, useComposerVoiceDictation } from "../useComposerVoiceDictation";
import { isLocallyHandledImportPending } from "../../../utils/dynamicImportRecovery";
import { __setVoiceDictationTraceEmitterForTest } from "../../../utils/voiceDictationTrace";
import type { StartVoiceDictationMicOptions, VoiceDictationMicCapture } from "../voiceDictationMic";
import { __resetPrewarmedVoiceDictationMicForTest, VoiceDictationMicError } from "../voiceDictationMic";
import {
  HALO_OPACITY_MIN,
  HALO_SCALE_MIN,
} from "../voiceDictationPresentation";
import type {
  VoiceDictationError,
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
const originalMediaDevices = Object.getOwnPropertyDescriptor(window.navigator, "mediaDevices");
const originalAudioContext = Object.getOwnPropertyDescriptor(window, "AudioContext");
const originalHasFocus = document.hasFocus;

function installFakeMicApis(getUserMediaImpl?: () => Promise<unknown>) {
  document.hasFocus = () => true;
  Object.defineProperty(window.navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: getUserMediaImpl ?? (async () => ({ getTracks: () => [] })),
    },
  });
  Object.defineProperty(window, "AudioContext", {
    configurable: true,
    value: function FakeAudioContext() {},
  });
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
}

interface FakeTransportHarness {
  transport: VoiceDictationTransport;
  callbacks: VoiceDictationTransportCallbacks | null;
  connectCount: number;
  finishCount: number;
  abortCount: number;
  lastChannelId: string | undefined;
  emitSessionMeta: (meta: { sessionId?: string; streamUrlSource?: "direct" | "raft_edge" }) => void;
  emitReady: () => void;
  emitPartial: (text: string) => void;
  emitFinal: (text: string, id?: number) => void;
  emitRefined: (event: VoiceDictationRefinedEvent) => void;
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
    emitReady: () => harness.callbacks?.onReady(),
    emitPartial: (text) => harness.callbacks?.onPartial(text),
    emitFinal: (text, id) => harness.callbacks?.onFinal(text, id),
    emitRefined: (event) => harness.callbacks?.onRefined?.(event),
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

function createFakeMicFactory(failWith?: VoiceDictationMicError) {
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
  role = "member",
}: {
  flagEnabled: boolean;
  sampleFlagEnabled?: boolean;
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
  transport,
  startMic,
  holdThresholdMs = 80,
  postStartFocusCheckMs,
  stopPostRollMs,
  onSubmitFeedback,
}: {
  channelId: string;
  transport: VoiceDictationTransport;
  startMic: (opts: StartVoiceDictationMicOptions) => Promise<VoiceDictationMicCapture>;
  holdThresholdMs?: number;
  postStartFocusCheckMs?: number;
  stopPostRollMs?: number;
  onSubmitFeedback?: (serverId: string, payload: VoiceDictationFeedbackRequest) => Promise<void>;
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
    fieldRef: fieldRefOf(textareaRef),
    getValue,
    syncComposerValue,
    transport,
    startMic,
    holdThresholdMs,
    postStartFocusCheckMs,
    stopPostRollMs,
    onSubmitFeedback,
  });

  return (
    <div>
      {dictation.enabled ? <ComposerVoiceDictationNotice {...dictation.noticeProps} /> : null}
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
          valueRef.current = "";
          setValue("");
          dictation.endOnSubmit();
        }}
      >
        Submit
      </button>
    </div>
  );
}

afterEach(() => {
  document.hasFocus = originalHasFocus;
  __resetPrewarmedVoiceDictationMicForTest();
  resetPrivacyModeForTests();
  resetUploadCapability();
  cleanup();
  clearDraftPendingFilesForTests();
  clearFailedSendMentionsForTests();
  restoreFakeMicApis();
  api.get = originalApiGet;
  api.post = originalApiPost;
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

  // Short tap immediately shows active yellow circle + flat halo (no spinner).
  fireEvent.pointerDown(initialButton, { button: 0, pointerId: 1, isPrimary: true });
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));
  // The Mic glyph keeps its idle size and stroke in the active circle (#triage:#667).
  assert.deepEqual(micGlyphMetrics(initialButton), idleMic);
  assert.equal(initialButton.getAttribute("aria-busy"), null);
  await act(async () => {});
  fireEvent.pointerUp(initialButton, { pointerId: 1 });
  await act(async () => {});

  assert.ok(screen.getByTestId("composer-voice-dictation-button") === initialButton);
  assert.equal(fakeTransport.connectCount, 1);
  assert.equal(fakeTransport.lastChannelId, CHANNEL_ID);

  // Already listening with resting flat halo before speech begins.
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
  });
  assert.ok(screen.queryByTestId("composer-voice-dictation-quota") === null);

  await act(async () => {
    fakeTransport.emitQuota({ used: 232, limit: 240, remaining: 8, resetsAt: "2026-11-27T00:00:00Z" });
  });
  const quotaBanner = screen.getByTestId("composer-voice-dictation-quota");
  assert.match(quotaBanner.textContent ?? "", /About 4 minutes of voice dictation left today/i);
  assert.match(quotaBanner.textContent ?? "", /Back (tomorrow )?at /i);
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
  const failingMic = createFakeMicFactory(new VoiceDictationMicError("mic_busy"));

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

  // Short tap while mic permission dialog is open: flat halo shows immediately,
  // and window blur during "starting" must NOT abort startup.
  fireEvent.pointerDown(button, { button: 0, pointerId: 3, isPrimary: true });
  fireEvent.pointerUp(button, { pointerId: 3 });
  await act(async () => {});
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));

  fireEvent.blur(window);
  await act(async () => {});
  assert.ok(screen.getByTestId("composer-voice-dictation-halo"));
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

test("submitting post-stop sends immediately (WYSIWYG), while submitting with active mic flushes and waits briefly for trailing words", async () => {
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
    const submit = async () => {
      if (dictation.awaitingSubmitFinal) return;
      const wait = dictation.waitForPendingFinal();
      if (wait === false || (wait && !(await wait))) return;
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
                void submit();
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
          disabled={dictation.awaitingSubmitFinal}
          aria-busy={dictation.awaitingSubmitFinal ? "true" : undefined}
          onClick={() => void submit()}
        >
          {dictation.awaitingSubmitFinal ? "Sending…" : "Send"}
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

  // Case 2: Send while mic is still actively listening stops & flushes immediately, disables Send while waiting,
  // and sends once the trailing final arrives.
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
  assert.equal(submitBtn.disabled, true, "Send button shows waiting state while active mic drains");
  assert.equal(submitBtn.getAttribute("aria-busy"), "true");
  assert.ok(screen.queryByTestId("composer-voice-dictation-halo") === null, "mic returns to idle immediately");
  assert.deepEqual(sentMessages, ["Please ship"], "not sent until trailing final arrives (or <=1s timeout)");

  await act(async () => {
    fakeTransport.emitFinal("Live text!", 1);
  });
  await waitFor(() => assert.deepEqual(sentMessages, ["Please ship", "Live text!"]));
  assert.equal(textarea.value, "");
  assert.equal(submitBtn.disabled, false);
  assert.ok(screen.queryByTestId("composer-voice-dictation-provisional-underline") === null);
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
  const directTransport = createDirectVoiceDictationTransport({
    requestPermit: async () => {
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
    },
  });

  render(
    <HookHarness channelId={CHANNEL_ID} transport={directTransport} startMic={fakeMic.startMic} />,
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
    assert.ok(Number(emitted[0]?.attrs.mic_start_ms) >= 30, `expected mic_start_ms >= 30, got ${String(emitted[0]?.attrs.mic_start_ms)}`);
    assert.ok(Number(emitted[0]?.attrs.connect_ms) >= 30, `expected connect_ms >= 30, got ${String(emitted[0]?.attrs.connect_ms)}`);
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
    __setVoiceDictationTraceEmitterForTest(null);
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
    assert.equal(emitted[0]?.attrs.stopped_by, "error");
    assert.equal(emitted[0]?.attrs.error_code, "failed");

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
    assert.equal(emitted[0]?.attrs.stopped_by, "error");
    assert.equal(emitted[0]?.attrs.error_code, "failed");
  } finally {
    __setVoiceDictationEngineLoaderForTest(null);
    __setVoiceDictationTraceEmitterForTest(null);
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

  // Keyboard activation (`detail: 0`) still stops cleanly.
  fireEvent.click(button, { detail: 0 });
  await waitFor(() => {
    assert.equal(controls.getAttribute("data-dictation-phase"), "idle");
  });
  await waitFor(() => {
    assert.equal(fakeMic.getFlushCount(), 1);
  });
});

test("internal post-dictation bad-case strip stays hidden off-flag, defaults consent unchecked, and includes sample only on explicit opt-in", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, sampleFlagEnabled: false, role: "member" });
  const fakeTransportOff = createFakeTransport();
  const fakeMicOff = createFakeMicFactory();

  // 1. Flag off -> strip never appears after dictation completes.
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
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "bad-case strip must stay hidden when sample flag is off");
  firstRender.unmount();

  // 2. Flag on, privacy mode on -> strip stays hidden. Once privacy mode is off, strip appears with unchecked consent.
  resetServerFeatureFlagsForTests();
  seedStores({ flagEnabled: true, sampleFlagEnabled: true, role: "member" });
  setPrivacyMode(true);
  const fakeTransport = createFakeTransport();
  const fakeMic = createFakeMicFactory();
  const submitted: Array<{ serverId: string; payload: VoiceDictationFeedbackRequest }> = [];

  render(
    <HookHarness
      channelId={CHANNEL_ID}
      transport={fakeTransport.transport}
      startMic={fakeMic.startMic}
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
  assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "bad-case strip must stay hidden under privacy mode");

  act(() => {
    resetPrivacyModeForTests();
    setPrivacyMode(false);
  });

  const openBtn = await screen.findByTestId("composer-voice-dictation-feedback-open");
  fireEvent.click(openBtn);
  const consentBox = screen.getByTestId("composer-voice-dictation-feedback-consent");
  assert.equal(consentBox.getAttribute("aria-checked"), "false", "sample consent must default to unchecked");

  fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-tag-wrong_word"));
  fireEvent.change(screen.getByTestId("composer-voice-dictation-feedback-note"), { target: { value: "  heard rafted  " } });
  fireEvent.click(screen.getByTestId("composer-voice-dictation-feedback-submit"));

  await waitFor(() => assert.ok(screen.getByTestId("composer-voice-dictation-feedback-saved")));
  assert.deepEqual(submitted[0], {
    serverId: "server-1",
    payload: {
      sessionId: "jti_internal_1",
      rating: "bad",
      tags: ["wrong_word"],
      note: "heard rafted",
    },
  });

  // 3. Second dictation -> checking consent sends sample with raw + refined text.
  fireEvent.click(btn);
  await waitFor(() => assert.equal(fakeTransport.connectCount, 2));
  act(() => {
    fakeTransport.emitSessionMeta({ sessionId: "jti_internal_2" });
    fakeTransport.emitReady();
    fakeTransport.emitFinal("second raw", 1);
    fakeTransport.emitRefined({ scope: "session", raw: "second raw", text: "Second refined." });
    fakeTransport.emitFinished();
  });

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
      },
    },
  });
});

test("Option A end-to-end UI: hold vs tap vs keyboard vs deferred lazy press send exact v2 start.mode and retain composing underline after release until final refine settles", async () => {
  installFakeMicApis();
  seedStores({ flagEnabled: true, role: "member" });

  class FakeUiV2Socket implements VoiceDictationWebSocketLike {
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
  const makeV2Permit = (): VoiceDictationV2PermitIssued => ({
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

  const directTransport = createDirectVoiceDictationTransport({
    requestPermit: async () => makeV2Permit(),
    createWebSocket: () => {
      const ws = new FakeUiV2Socket();
      sockets.push(ws);
      return ws;
    },
  });
  const fakeMic = createFakeMicFactory();

  const view = render(
    <HookHarness
      channelId={CHANNEL_ID}
      transport={directTransport}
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
        transport={directTransport}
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
