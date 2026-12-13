// Raft's dictation in the Artifact comment box and on the phone talk bar (#proj-workspace:#462, artin 2026-11-27):
// - the box shows the message composer's mic when voice_dictation_v1 is on for a member, and none when it is off
//   or for a guest; the phone talk bar shows its own mic only then, and is as before otherwise;
// - the talk bar's mic opens the reply box, focuses it and starts dictation in the same press, and works as the box's
//   mic does: a tap dictates until the next tap, a hold until the finger lifts (Jasper, raft-design #1486), a keyboard
//   press until the next;
// - Send uses Option A (#wg-live:#71): 0 ms WYSIWYG when settled or already finishing, and a bounded <= 700 ms tail
//   flush with busy/spinner feedback when an active mic has in-flight speech/transcript; keepInBackground stays 0 ms WYSIWYG.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, it, vi } from "vitest";
import { ToastProvider } from "@botiverse/raft-ui";
import { asArtifactCommentId, asArtifactId, asChannelId } from "@botiverse/raft-shared";
import type { ArtifactComment, ArtifactViewerData } from "@botiverse/raft-shared";

// One fake stream for every box (the SDK's direct transport), driven by the test.
const fake = vi.hoisted(() => {
  const state = {
    lastChannelId: undefined as string | undefined,
    connects: [] as Array<{ channelId: string | undefined; mode: unknown }>,
    callbacks: null as null | {
      onSessionMeta?: (meta: { sessionId: string }) => void;
      onReady: () => void;
      onPartial: (text: string) => void;
      onFinal: (text: string, id?: number) => void;
      onFinished: (detail?: { reason: "done" | "stop_timeout" | "stop_disconnected" }) => void;
    },
    resolveFinish: null as null | (() => void),
  };
  return state;
});

vi.mock("../src/features/composer/voiceDictationDirectPermit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/features/composer/voiceDictationDirectPermit")>();
  return {
    ...actual,
    createRaftDictationPermitRequester: (context: { serverId: string; channelId?: string }) => {
      fake.lastChannelId = context.channelId;
      return actual.createRaftDictationPermitRequester(context);
    },
  };
});

vi.mock("@holtjs/live/dictation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@holtjs/live/dictation")>();
  const fakeTransport = {
    connect: async (params: { mode?: unknown }, callbacks: typeof fake.callbacks) => {
      fake.connects.push({ channelId: fake.lastChannelId, mode: params.mode });
      fake.callbacks = callbacks;
      return {
        sendAudio: () => undefined,
        // The server's last final can come after the mic stopped: finish waits until the test says.
        finish: () => new Promise<void>((resolve) => { fake.resolveFinish = resolve; }),
        abort: () => { fake.resolveFinish?.(); fake.resolveFinish = null; },
      };
    },
  };
  return {
    ...actual,
    prewarmDictationMic: async () => undefined,
    prewarmDictationOpus: async () => undefined,
    startDictationMicCapture: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    createDictationClient: (options: Parameters<typeof actual.createDictationClient>[0]) => actual.createDictationClient({
      ...options,
      transport: options.transport ?? (fakeTransport as NonNullable<Parameters<typeof actual.createDictationClient>[0]["transport"]>),
    }),
  };
});

vi.mock("../src/apps/artifacts/useWorkspaceArtifactsEnabled", () => ({
  useWorkspaceArtifactsEnabled: () => true,
}));

const { TestIntlProvider } = await import("./helpers/intl");
const { useServerStore } = await import("../src/store/serverStore");
const { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests, VOICE_DICTATION_FEATURE_FLAG_KEY, VOICE_FEEDBACK_SAMPLE_FLAG_KEY } = await import("../src/store/serverFeatureFlags");
const { resetPrivacyModeForTests, setPrivacyMode } = await import("../src/store/privacyMode");
const { __setVoiceDictationOutcomeSenderForTest } = await import("../src/features/composer/voiceDictationOutcome");
const { resetVoiceDictationFeedbackPolicyForTest } = await import("../src/features/composer/voiceDictationFeedbackPolicy");
import type { VoiceDictationOutcomeReport } from "../src/features/composer/voiceDictationOutcome";
const { ArtifactCommentsProvider } = await import("../src/apps/artifacts/ArtifactCommentsContext");
const { ArtifactReviewProvider, TOUCH_QUERY } = await import("../src/apps/artifacts/ArtifactReviewContext");
const { ArtifactPhoneTalkBar, ArtifactPhoneTalkComposer, ArtifactPhoneTalkProvider } = await import("../src/apps/artifacts/ArtifactPhoneTalkBar");
const { ArtifactConversationProvider } = await import("../src/apps/artifacts/ArtifactConversationProvider");
const { default: ArtifactCommentBox } = await import("../src/apps/artifacts/ArtifactCommentBox");
import type { ArtifactCommentBoxDraftOption, ArtifactCommentBoxKeep } from "../src/apps/artifacts/ArtifactCommentBox";
const { LIST_ON_ARTIFACT } = await import("../src/apps/artifacts/artifactListCompose");
const { PHONE_QUERY } = await import("../src/apps/artifacts/artifactPhoneHistory");
const { setArtifactSourceForTests } = await import("../src/apps/artifacts/artifactSource");
const { releasePrewarmedDictationMic } = await import("@holtjs/live/dictation");
import type { ArtifactSource } from "../src/apps/artifacts/artifactSource";

const ARTIFACT_ID = asArtifactId("pt_voice_462");
const CONVERSATION_ID = "11111111-1111-4111-8111-111111111111";
const SERVER_ID = "server-1";
const ME = { type: "user" as const, id: "u_me", name: "me", displayName: "Me", avatarUrl: null };
const realMatchMedia = window.matchMedia;
const originalMediaDevices = Object.getOwnPropertyDescriptor(window.navigator, "mediaDevices");
const originalAudioContext = Object.getOwnPropertyDescriptor(window, "AudioContext");
const originalHasFocus = document.hasFocus;

function installMedia({ phone, touch }: { phone: boolean; touch: boolean }) {
  window.matchMedia = ((query: string) => ({
    matches: (query === PHONE_QUERY && phone) || (query === TOUCH_QUERY && touch),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

function installMicApis() {
  document.hasFocus = () => true;
  Object.defineProperty(window.navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [] }) } });
  Object.defineProperty(window, "AudioContext", { configurable: true, value: function FakeAudioContext() {} });
}

function seed({ flag, sampleFlag = false, role = "member" }: { flag: boolean; sampleFlag?: boolean; role?: "member" | "guest" }) {
  useServerStore.setState({ current: { id: SERVER_ID, name: "Server", slug: "server", ownerId: "u_me", role, plan: "free" }, members: [] } as never);
  setServerFeatureFlagForTests(SERVER_ID, VOICE_DICTATION_FEATURE_FLAG_KEY, flag);
  setServerFeatureFlagForTests(SERVER_ID, VOICE_FEEDBACK_SAMPLE_FLAG_KEY, sampleFlag);
}

function makeViewerData(): ArtifactViewerData {
  return {
    card: {
      id: ARTIFACT_ID,
      title: "Trip plan",
      description: null,
      kind: "markdown",
      version: 1,
      latestVersion: 1,
      commentCount: 0,
      home: { kind: "conversation", conversationId: asChannelId(CONVERSATION_ID), conversationLabel: "#proj-workspace" },
      author: ME,
      following: true,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z",
    },
    files: [{ path: "plan.md", entry: true, kind: "markdown", contentType: "text/markdown", sizeBytes: 256 }],
    versions: [{ version: 1, label: null, note: null, publisher: ME, createdAt: "2026-11-27T00:00:00.000Z", sizeBytes: 256, fileCount: 1, changedPaths: ["plan.md"] }],
    capabilities: { comment: true, publish: true, settle: false, rename: false, moveHome: false, narrowHome: false, unpublish: false, delete: false, takedown: false },
  } as ArtifactViewerData;
}

function useSource(posted: Array<{ body: unknown }>) {
  let seq = 0;
  setArtifactSourceForTests({
    kind: "stand-in",
    getComments: async () => ({ comments: [], olderCursor: null }),
    reviewDrafts: async () => ({ drafts: [] }),
    willNotify: async () => ({ recipients: [] }),
    mentionCandidates: async () => ({ candidates: [] }),
    postComment: async (_id: string, input: { body: ArtifactComment["body"]; target: ArtifactComment["target"] }) => {
      seq += 1;
      posted.push({ body: input.body });
      const comment: ArtifactComment = {
        id: asArtifactCommentId(`c_voice_${seq}`),
        artifactId: ARTIFACT_ID,
        version: 1,
        target: input.target,
        replyTo: null,
        author: ME,
        body: input.body,
        images: [],
        resolvedAt: null,
        resolvedBy: null,
        deletedAt: null,
        createdAt: "2026-11-27T08:00:00.000Z",
        updatedAt: "2026-11-27T08:00:00.000Z",
      };
      return { comment };
    },
  } as unknown as ArtifactSource);
}

function DesktopBox(props: {
  draftOption?: ArtifactCommentBoxDraftOption;
  keepRef?: { current: (() => ArtifactCommentBoxKeep) | null };
} = {}) {
  return (
    <TestIntlProvider>
      <ToastProvider>
        <ArtifactConversationProvider conversationId={CONVERSATION_ID} name="#proj-workspace">
          <ArtifactCommentsProvider data={makeViewerData()}>
            <ArtifactCommentBox
              mode={{ kind: "new", target: LIST_ON_ARTIFACT, replyTo: null }}
              draftOption={props.draftOption}
              keepRef={props.keepRef}
            />
          </ArtifactCommentsProvider>
        </ArtifactConversationProvider>
      </ToastProvider>
    </TestIntlProvider>
  );
}

function PhoneTalk() {
  const data = makeViewerData();
  function Harness() {
    const viewer = useRef<HTMLDivElement | null>(null);
    return (
      <div ref={viewer} tabIndex={-1} data-artifact-focus="">
        <ArtifactPhoneTalkBar author={data.card.author} variant="page" />
        <ArtifactPhoneTalkComposer author={data.card.author} viewer={() => viewer.current} />
      </div>
    );
  }
  return (
    <TestIntlProvider>
      <ToastProvider>
        <ArtifactCommentsProvider data={data}>
          <ArtifactReviewProvider>
            <ArtifactPhoneTalkProvider data={data} enabled onOpenVersions={() => {}}>
              <Harness />
            </ArtifactPhoneTalkProvider>
          </ArtifactReviewProvider>
        </ArtifactCommentsProvider>
      </ToastProvider>
    </TestIntlProvider>
  );
}

afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
  document.hasFocus = originalHasFocus;
  if (originalMediaDevices) Object.defineProperty(window.navigator, "mediaDevices", originalMediaDevices);
  else delete (window.navigator as { mediaDevices?: unknown }).mediaDevices;
  if (originalAudioContext) Object.defineProperty(window, "AudioContext", originalAudioContext);
  else delete (window as { AudioContext?: unknown }).AudioContext;
  releasePrewarmedDictationMic();
  fake.lastChannelId = undefined;
  __setVoiceDictationOutcomeSenderForTest(null);
  resetVoiceDictationFeedbackPolicyForTest();
  resetPrivacyModeForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
  localStorage.clear();
  fake.connects = [];
  fake.callbacks = null;
  fake.resolveFinish = null;
});

describe("#462 Raft's dictation in the Artifact comment box", () => {
  it("shows the box's mic only with voice_dictation_v1 on for a member", async () => {
    installMedia({ phone: false, touch: false });
    installMicApis();
    useSource([]);

    seed({ flag: false });
    const off = render(<DesktopBox />);
    await act(async () => {});
    assert.ok(screen.queryByTestId("composer-voice-dictation-button") === null, "flag off: no mic");
    off.unmount();

    seed({ flag: true, role: "guest" });
    const guest = render(<DesktopBox />);
    await act(async () => {});
    assert.ok(screen.queryByTestId("composer-voice-dictation-button") === null, "a guest: no mic");
    guest.unmount();

    seed({ flag: true });
    render(<DesktopBox />);
    await act(async () => {});
    const mic = screen.getByTestId("composer-voice-dictation-button");
    assert.ok(mic.closest("[data-slot='composer-actions']"), "the mic sits in the toolbar's actions, after the image button");
  });

  it("starts with the Artifact's conversation as context, sends post-stop in 0 ms WYSIWYG, and short-flushes active-mic in-flight tail words (#wg-live:#71)", async () => {
    installMedia({ phone: false, touch: false });
    installMicApis();
    seed({ flag: true });
    const posted: Array<{ body: unknown }> = [];
    useSource(posted);
    render(<DesktopBox />);
    await act(async () => {});

    const input = screen.getByTestId("artifact-comment-input") as HTMLTextAreaElement;
    const mic = screen.getByTestId("composer-voice-dictation-button");
    const sendBtn = screen.getByTestId("artifact-comment-send") as HTMLButtonElement;
    input.focus();
    fireEvent.click(mic);
    // The dictation engine loads on first use (voiceDictationLazyHost), then connects with immediate "tap" mode.
    await waitFor(() => assert.deepEqual(fake.connects, [{ channelId: CONVERSATION_ID, mode: "tap" }], "the conversation it is open in is the context"));
    await act(async () => {
      fake.callbacks?.onReady();
      fake.callbacks?.onPartial("Please ship");
    });
    assert.equal(input.value, "Please ship");
    // Stop: background refinement is still in flight -> Send stays 0 ms synchronous WYSIWYG.
    fireEvent.click(mic);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });

    fireEvent.click(sendBtn);
    await waitFor(() => assert.equal(posted.length, 1));
    assert.match(JSON.stringify(posted[0]!.body), /Please ship/, "post-stop Send immediately posts what is currently visible");
    assert.equal(sendBtn.getAttribute("aria-busy"), null);

    // Late final arriving after submit must not write into the cleared box.
    await act(async () => {
      fake.callbacks?.onFinal("Please ship it on Friday.", 1);
    });
    assert.equal(input.value, "");

    // Active-mic Send with provisional text triggers Option A short tail flush with Spinner/busy feedback.
    fireEvent.click(mic);
    await waitFor(() => assert.equal(fake.connects.length, 2));
    await act(async () => {
      fake.callbacks?.onReady();
      fake.callbacks?.onPartial("Ship right now");
    });
    assert.equal(input.value, "Ship right now");
    assert.equal(mic.getAttribute("aria-pressed"), "true");

    fireEvent.click(sendBtn);
    await waitFor(() => assert.ok(fake.resolveFinish !== null, "active-mic in-flight Send triggers short tail flush via finish()"));
    assert.equal(posted.length, 1, "waits briefly for tail words before posting");
    assert.equal(sendBtn.getAttribute("aria-disabled"), "true");
    assert.equal(sendBtn.getAttribute("aria-busy"), "true");
    assert.ok(sendBtn.querySelector("[role='presentation']"), "Send button renders compact Spinner while flushing");
    assert.equal(mic.getAttribute("aria-pressed"), "false");
    assert.ok(screen.getByTestId("composer-voice-dictation-spinner"), "Mic exits yellow halo into neutral finishing ring");

    await act(async () => {
      fake.callbacks?.onFinal("Ship right now please.", 2);
      fake.callbacks?.onFinished({ reason: "done" });
      fake.resolveFinish?.();
      fake.resolveFinish = null;
    });
    await waitFor(() => assert.equal(posted.length, 2));
    assert.match(JSON.stringify(posted[1]!.body), /Ship right now please\./, "active-mic Send posts newly arrived tail words");
    assert.equal(sendBtn.getAttribute("aria-busy"), null);
    assert.equal(input.value, "");
  });

  it("keeps settled listening and keepInBackground 0 ms WYSIWYG, and cancels pending comment send on Esc (#wg-live:#71)", async () => {
    installMedia({ phone: false, touch: false });
    installMicApis();
    seed({ flag: true });
    const posted: Array<{ body: unknown }> = [];
    const savedDrafts: unknown[] = [];
    const keepRef = { current: null as (() => ArtifactCommentBoxKeep) | null };
    useSource(posted);
    render(
      <DesktopBox
        draftOption={{
          onSave: async (body) => { savedDrafts.push(body); },
        }}
        keepRef={keepRef}
      />,
    );
    await act(async () => {});

    const input = screen.getByTestId("artifact-comment-input") as HTMLTextAreaElement;
    const mic = screen.getByTestId("composer-voice-dictation-button");
    const sendBtn = screen.getByTestId("artifact-comment-send") as HTMLButtonElement;
    input.focus();

    // 1. Settled listening (> 600 ms since final, no provisional, no speech) sends in 0 ms WYSIWYG without waiting on finish().
    fireEvent.click(mic);
    await waitFor(() => assert.equal(fake.connects.length, 1));
    await act(async () => {
      fake.callbacks?.onReady();
      fake.callbacks?.onFinal("Settled comment", 1);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
    fireEvent.click(sendBtn);
    await waitFor(() => assert.equal(posted.length, 1));
    assert.match(JSON.stringify(posted[0]!.body), /Settled comment/);
    assert.equal(fake.resolveFinish, null, "settled listening does not wait on finish()");

    // 2. Mouse pointerDown + click on Send keeps textarea focus (focusableWhenDisabled + tooltip) so Esc cancels posting cleanly.
    fireEvent.click(mic);
    await waitFor(() => assert.equal(fake.connects.length, 2));
    await act(async () => {
      fake.callbacks?.onReady();
      fake.callbacks?.onPartial("Cancel comment send");
    });
    input.focus();
    const downNotCancelled = fireEvent.pointerDown(sendBtn);
    assert.equal(downNotCancelled, false, "mouse press on Send preserves textarea focus for Esc cancellation");
    fireEvent.click(sendBtn);
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), "true"));
    assert.equal(sendBtn.getAttribute("aria-disabled"), "true", "focusableWhenDisabled keeps disabled Send focusable for tooltip");
    fireEvent.focus(sendBtn);
    await waitFor(() => assert.ok(screen.getByText("Finishing dictation…", { selector: "[data-slot='tooltip-content'], [role='tooltip'], div, span" })));
    input.focus();
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    await waitFor(() => assert.equal(sendBtn.getAttribute("aria-busy"), null));
    assert.equal(posted.length, 1, "Esc cancels pending comment post");
    assert.equal(input.value, "Cancel comment send");

    // 3. keepInBackground() stays 0 ms synchronous WYSIWYG even when an active mic has in-flight partial text.
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(mic);
    await waitFor(() => assert.equal(fake.connects.length, 3));
    await act(async () => {
      fake.callbacks?.onReady();
      fake.callbacks?.onPartial("Keep draft synchronously");
    });
    let keepOutcome: ArtifactCommentBoxKeep | undefined;
    act(() => { keepOutcome = keepRef.current?.(); });
    assert.equal(keepOutcome, "kept", "keepInBackground returns synchronously");
    assert.equal(fake.resolveFinish, null, "keepInBackground aborts transport immediately without waiting on finish()");
    await waitFor(() => assert.equal(savedDrafts.length, 1));
    assert.match(JSON.stringify(savedDrafts[0]), /Keep draft synchronously/);
  });

  // shortcut-test: voice-dictation
  it("toggles tap dictation via Ctrl+Shift+S inside the Artifact comment box textarea (#triage:#708)", async () => {
    installMedia({ phone: false, touch: false });
    installMicApis();
    seed({ flag: true });
    useSource([]);

    render(<DesktopBox />);
    await act(async () => {});

    const input = screen.getByTestId("artifact-comment-input") as HTMLTextAreaElement;
    const mic = screen.getByTestId("composer-voice-dictation-button");
    assert.equal(mic.getAttribute("aria-keyshortcuts"), "Control+Shift+S");
    input.focus();

    const startEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { input.dispatchEvent(startEvent); });
    assert.equal(startEvent.defaultPrevented, true);
    await waitFor(() => assert.deepEqual(fake.connects, [{ channelId: CONVERSATION_ID, mode: "tap" }]));
    await act(async () => {
      fake.callbacks?.onReady();
      fake.callbacks?.onPartial("Dictated in comment box");
    });
    assert.equal(mic.getAttribute("aria-pressed"), "true");
    assert.equal(input.value, "Dictated in comment box");

    const stopEvent = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => { input.dispatchEvent(stopEvent); });
    assert.equal(stopEvent.defaultPrevented, true);
    assert.equal(mic.getAttribute("aria-pressed"), "false");
    await waitFor(() => assert.ok(fake.resolveFinish !== null, "second shortcut press stops cleanly rather than aborting"));
  });

  it("reports submitted dictation outcome (not abandoned) and portals the floating feedback popover outside the comment box", async () => {
    installMedia({ phone: false, touch: false });
    installMicApis();
    seed({ flag: true, sampleFlag: true });
    setPrivacyMode(false);
    const posted: Array<{ body: unknown }> = [];
    const outcomes: VoiceDictationOutcomeReport[] = [];
    __setVoiceDictationOutcomeSenderForTest((report) => outcomes.push(report));
    useSource(posted);

    render(<DesktopBox />);
    await act(async () => {});

    const box = screen.getByTestId("artifact-comment-box");
    const input = screen.getByTestId("artifact-comment-input") as HTMLTextAreaElement;
    const mic = screen.getByTestId("composer-voice-dictation-button");
    input.focus();
    fireEvent.click(mic);
    await waitFor(() => assert.equal(fake.connects.length, 1));
    await act(async () => {
      fake.callbacks?.onSessionMeta?.({ sessionId: "jti_artifact_comment_1" });
      fake.callbacks?.onReady();
      fake.callbacks?.onFinal("Looks good to ship", 1);
      fake.callbacks?.onFinished({ reason: "done" });
    });
    await waitFor(() => assert.equal(input.value, "Looks good to ship"));
    assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") === null, "feedback waits until comment is sent");

    fireEvent.click(screen.getByTestId("artifact-comment-send"));
    await waitFor(() => assert.equal(posted.length, 1));
    await waitFor(() => assert.equal(outcomes.length, 1));
    assert.equal(outcomes[0]!.sessionId, "jti_artifact_comment_1");
    assert.equal(outcomes[0]!.clientMetrics.abandoned, false, "posted Artifact comment must report submitted, not abandoned");
    assert.equal(outcomes[0]!.clientMetrics.sentAsIs, true);

    const popover = await screen.findByTestId("composer-voice-dictation-feedback-popover");
    assert.ok(screen.queryByTestId("composer-voice-dictation-feedback") !== null);
    assert.ok(!box.contains(popover), "feedback popover must portal outside the comment box to avoid Popover/ScrollArea clipping");
  });
});

describe("#462 the phone talk bar's mic", () => {
  it("is absent when dictation isn't available, so the bar is as before", async () => {
    installMedia({ phone: true, touch: true });
    installMicApis();
    seed({ flag: false });
    useSource([]);
    render(<PhoneTalk />);
    await act(async () => {});
    assert.ok(screen.getByTestId("artifact-phone-talk-input"));
    assert.ok(screen.queryByTestId("artifact-phone-talk-mic") === null, "no mic on the bar");
  });

  async function renderTalkBar() {
    installMedia({ phone: true, touch: true });
    installMicApis();
    seed({ flag: true });
    useSource([]);
    render(<PhoneTalk />);
    await act(async () => {});
  }

  function boxControls() {
    const composer = screen.getByTestId("artifact-phone-talk-composer");
    const controls = composer.querySelector("[data-testid='composer-voice-dictation-controls']");
    assert.ok(controls, "the reply box has its own mic");
    return controls;
  }

  it("opens the reply box, focuses it and starts dictation in the same press; a tap dictates until the next tap", async () => {
    await renderTalkBar();

    let focusedInPress: Element | null = null;
    act(() => {
      fireEvent.pointerDown(screen.getByTestId("artifact-phone-talk-mic"), { button: 0, pointerId: 11, isPrimary: true, pointerType: "touch" });
      focusedInPress = document.activeElement;
    });
    const composer = screen.getByTestId("artifact-phone-talk-composer");
    const input = screen.getByTestId("artifact-comment-input");
    assert.ok(composer.contains(input));
    assert.ok(focusedInPress === input, "the field has the focus within the press, so the keyboard comes up");
    const controls = boxControls();
    assert.ok(screen.queryByTestId("artifact-comment-mention-btn") === null, "the mic takes @'s place in the keyboard's row");
    // The placeholder's words are drawn one line, cut with "…", over the field (a focused field draws no ellipsis);
    // the field keeps its own placeholder for assistive tech.
    const overlay = screen.getByTestId("artifact-comment-placeholder");
    assert.equal(overlay.getAttribute("aria-hidden"), "true");
    assert.equal(overlay.textContent, input.getAttribute("placeholder"));
    assert.notEqual(controls.getAttribute("data-dictation-phase"), "idle", "dictation started from the talk bar's press");
    // A short tap: the finger lifts before the hold threshold, and dictation goes on with settled "tap" mode.
    act(() => { fireEvent.pointerUp(document.body, { pointerId: 11 }); });
    await waitFor(() => assert.equal(fake.connects.length, 1, "the session connects once the engine has loaded"));
    assert.equal(await Promise.resolve(fake.connects[0]!.mode), "tap");
    assert.equal(controls.getAttribute("data-dictation-gesture"), "locked", "a tap dictates until the next tap");
    assert.notEqual(controls.getAttribute("data-dictation-phase"), "idle");
  });

  it("a hold dictates until the finger lifts, as the box's own mic", async () => {
    await renderTalkBar();

    act(() => {
      fireEvent.pointerDown(screen.getByTestId("artifact-phone-talk-mic"), { button: 0, pointerId: 12, isPrimary: true, pointerType: "touch" });
    });
    const controls = boxControls();
    // Held past the gesture's threshold (350ms): push to talk with settled "hold" mode.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
    assert.equal(controls.getAttribute("data-dictation-gesture"), "holding", "a hold is push to talk");
    assert.notEqual(controls.getAttribute("data-dictation-phase"), "idle");
    assert.equal(await Promise.resolve(fake.connects[0]!.mode), "hold");
    act(() => { fireEvent.pointerUp(document.body, { pointerId: 12 }); });
    assert.equal(controls.getAttribute("data-dictation-gesture"), "idle", "letting go stops");
  });

  it("a keyboard press opens the box and dictates until the next press", async () => {
    await renderTalkBar();

    act(() => {
      // Enter / Space on a button: a click with detail 0.
      fireEvent.click(screen.getByTestId("artifact-phone-talk-mic"), { detail: 0 });
    });
    assert.ok(document.activeElement === screen.getByTestId("artifact-comment-input"));
    const controls = boxControls();
    assert.notEqual(controls.getAttribute("data-dictation-phase"), "idle", "dictation started from the keyboard's press");
    await waitFor(() => assert.equal(fake.connects.length, 1));
    assert.equal(fake.connects[0]!.mode, "tap");
    assert.equal(controls.getAttribute("data-dictation-gesture"), "locked");
  });
});
