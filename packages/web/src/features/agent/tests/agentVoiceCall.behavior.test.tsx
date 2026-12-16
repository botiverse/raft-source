import "../../../../tests/helpers/domSetup";

import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import {
  AGENT_CODEX_REALTIME_SOCKET_EVENT,
  CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY,
} from "@botiverse/raft-shared";

import api from "../../../api/client";
import { getSocket, resetSocket } from "../../../api/socket";
import { en } from "../../../i18n/messages/en";
import { useAuthStore } from "../../../store/authStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../../../store/serverFeatureFlags";
import { resetPrivacyModeForTests } from "../../../store/privacyMode";
import { useServerStore } from "../../../store/serverStore";
import { useMachineStore } from "../../../store/machineStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { AgentVoiceCallWindow } from "../AgentVoiceCallWindow";
import { loadAgentVoiceCallCard } from "../agentVoiceCallCardChunk";
import { useAgentVoiceCallAction } from "../agentVoiceCallEntry";
import { MAX_CAPTIONS_KEPT, formatCallClock, useAgentVoiceCallStore, withCaption } from "../agentVoiceCallStore";
import { codexRealtimeProblemOf, setCodexRealtimeWebrtcDepsForTests } from "../codexRealtimeCallClient";

// Experimental Codex Realtime WebRTC voice calls (#oar-raft:#97; #wg-live:#68):
// guards Call button eligibility, SDP offer/answer exchange, Socket.IO captions,
// mute/speaker/playback controls, mid-call mic loss, logout teardown, and
// refusal handling without any dependency on `@holtjs/live-client`.
const SERVER = "server-1";
const AGENT = { id: "agent-1", name: "Wug", avatarUrl: null };
const CODEX_OFFER_SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const CODEX_ANSWER_SDP = "v=0\r\no=- 2 2 IN IP4 198.51.100.2\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

beforeAll(() => loadAgentVoiceCallCard());

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setCodexRealtimeWebrtcDepsForTests(null);
  resetSocket();
  useAgentVoiceCallStore.setState(useAgentVoiceCallStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useMachineStore.setState({ machines: [] } as never);
  resetServerFeatureFlagsForTests();
  resetPrivacyModeForTests();
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null } as never);
  for (const storage of new Set([window.localStorage, globalThis.localStorage])) storage?.removeItem("slock_access_token");
});

function fmt(id: keyof typeof en, values: Record<string, string | number> = {}) {
  return Object.entries(values).reduce((text, [key, value]) => text.replace(`{${key}}`, String(value)), en[id] as string);
}

function renderWindow() {
  return render(createElement(TestIntlProvider, null, createElement(AgentVoiceCallWindow)));
}

function stateText() {
  return screen.getByTestId("agent-voice-call-state").textContent;
}

function phase() {
  return screen.getByTestId("agent-voice-call-window").getAttribute("data-phase");
}

function notesText() {
  return screen.queryByTestId("agent-voice-call-notes")?.textContent ?? "";
}

function captionsText() {
  return screen.getByTestId("agent-voice-call-captions").textContent ?? "";
}

function createFakeCodexWebrtcHarness(options: {
  playRejects?: boolean;
  getUserMediaError?: unknown;
} = {}) {
  const trackListeners = new Map<string, Array<() => void>>();
  const track = {
    enabled: true,
    stop: vi.fn(),
    addEventListener: vi.fn((event: string, fn: () => void) => {
      const list = trackListeners.get(event) ?? [];
      list.push(fn);
      trackListeners.set(event, list);
    }),
    removeEventListener: vi.fn((event: string, fn: () => void) => {
      const list = trackListeners.get(event);
      if (list) trackListeners.set(event, list.filter((item) => item !== fn));
    }),
    emitEnded: () => {
      for (const fn of trackListeners.get("ended") ?? []) fn();
    },
  };
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;

  const dataChannels: string[] = [];
  let remoteSdp: string | null = null;
  let shouldRejectPlay = Boolean(options.playRejects);
  const audioEl = {
    autoplay: false,
    playsInline: false,
    muted: false,
    srcObject: null as unknown,
    play: vi.fn(async () => {
      if (shouldRejectPlay) {
        shouldRejectPlay = false;
        throw new Error("NotAllowedError");
      }
      return undefined;
    }),
    pause: vi.fn(),
  };

  const pcConfigs: Array<RTCConfiguration | undefined> = [];
  const pc = {
    iceGatheringState: "complete" as RTCIceGatheringState,
    connectionState: "new" as RTCPeerConnectionState,
    localDescription: null as RTCSessionDescriptionInit | null,
    ontrack: null as ((event: RTCTrackEvent) => void) | null,
    onconnectionstatechange: null as (() => void) | null,
    addTrack: vi.fn(),
    createDataChannel: vi.fn((label: string) => {
      dataChannels.push(label);
      return { label, close: vi.fn() };
    }),
    createOffer: vi.fn(async () => ({ type: "offer" as const, sdp: CODEX_OFFER_SDP })),
    setLocalDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
      pc.localDescription = desc;
    }),
    setRemoteDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
      remoteSdp = desc.sdp ?? null;
      pc.connectionState = "connected";
      pc.onconnectionstatechange?.();
      pc.ontrack?.({ streams: [{} as MediaStream], track: {} as MediaStreamTrack } as unknown as RTCTrackEvent);
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    close: vi.fn(),
  };

  setCodexRealtimeWebrtcDepsForTests({
    getUserMedia: options.getUserMediaError !== undefined
      ? vi.fn(async () => { throw options.getUserMediaError; })
      : vi.fn(async () => stream),
    createPeerConnection: (configuration?: RTCConfiguration) => {
      pcConfigs.push(configuration);
      return pc as unknown as RTCPeerConnection;
    },
    createAudioElement: () => audioEl as unknown as HTMLAudioElement,
    iceGatherTimeoutMs: 50,
  });

  return {
    track,
    pc,
    pcConfigs,
    audioEl,
    dataChannels,
    getRemoteSdp: () => remoteSdp,
  };
}

function emitSocketCodexEvent(payload: Record<string, unknown>) {
  const socket = getSocket();
  for (const listener of socket.listeners(AGENT_CODEX_REALTIME_SOCKET_EVENT)) {
    (listener as (p: unknown) => void)(payload);
  }
}

function stubCodexPost(
  callId = "cr_call_1",
  options: {
    iceServers?: Array<{ urls: string[]; username?: string; credential?: string }>;
    iceServersError?: unknown;
  } = {},
) {
  return vi.spyOn(api, "post").mockImplementation(async (url: string) => {
    if (url.endsWith("/codex-realtime/ice-servers")) {
      if (options.iceServersError !== undefined) throw options.iceServersError;
      const list = options.iceServers ?? [];
      return {
        data: {
          iceServers: list,
          expiresAt: list.length > 0 ? "2026-12-10T09:00:00.000Z" : null,
        },
      } as never;
    }
    if (url.endsWith("/codex-realtime/calls")) {
      return { data: { callId, sdp: CODEX_ANSWER_SDP, realtimeSessionId: "rt_1" } } as never;
    }
    return { status: 204, data: "" } as never;
  });
}

test("codexRealtimeProblemOf maps HTTP refusals and failures to plain reasons", () => {
  const refused = (status: number, code?: string) => Object.assign(new Error("refused"), { response: { status, data: code ? { code } : {} } });
  assert.equal(codexRealtimeProblemOf(refused(404)), "not_allowed");
  assert.equal(codexRealtimeProblemOf(refused(409, "agent_offline")), "agent_offline");
  assert.equal(codexRealtimeProblemOf(refused(409, "unsupported_runtime")), "unsupported_runtime");
  assert.equal(codexRealtimeProblemOf(refused(409, "call_in_progress")), "unavailable");
  assert.equal(codexRealtimeProblemOf(refused(409, "auth_error")), "unavailable");
  assert.equal(codexRealtimeProblemOf(refused(409, "voice_call_unavailable")), "unavailable");
  assert.equal(codexRealtimeProblemOf(refused(409, "timed_out")), "failed");
  assert.equal(codexRealtimeProblemOf(refused(409, "toString")), "failed");
  assert.equal(codexRealtimeProblemOf(refused(429)), "rate_limited");
  assert.equal(codexRealtimeProblemOf(refused(500)), "failed");
  assert.equal(codexRealtimeProblemOf(new Error("Network Error")), "failed");
});

test("formatCallClock and withCaption format duration, keep multi-turn history, and cap at MAX_CAPTIONS_KEPT", () => {
  assert.equal(formatCallClock(0), "0:00");
  assert.equal(formatCallClock(192_400), "3:12");

  let lines = withCaption([], { id: "u1", mine: true, text: "Hello", final: false });
  lines = withCaption(lines, { id: "u1", mine: true, text: "Hello there", final: true });
  lines = withCaption(lines, { id: "a1", mine: false, text: "Hi", final: false });
  lines = withCaption(lines, { id: "a1", mine: false, text: "", final: false }); // unfinished empty changes nothing
  assert.equal(lines.length, 2);
  assert.equal(lines[1]!.text, "Hi");
  lines = withCaption(lines, { id: "a1", mine: false, text: "", final: true }); // finished empty withdraws
  assert.equal(lines.length, 1);
  lines = withCaption(lines, { id: "a2", mine: false, text: "Second", final: true });
  lines = withCaption(lines, { id: "u2", mine: true, text: "Third", final: true });
  assert.deepEqual(lines.map((l) => l.id), ["u1", "a2", "u2"]);

  // Bounded at MAX_CAPTIONS_KEPT, dropping only the oldest entries past the cap.
  let many: typeof lines = [];
  for (let i = 1; i <= MAX_CAPTIONS_KEPT + 5; i++) {
    many = withCaption(many, { id: `c-${i}`, mine: i % 2 === 1, text: `Turn ${i}`, final: true });
  }
  assert.equal(many.length, MAX_CAPTIONS_KEPT);
  assert.equal(many[0]!.id, "c-6");
  assert.equal(many[many.length - 1]!.id, `c-${MAX_CAPTIONS_KEPT + 5}`);
});

test("Codex Realtime live captions render unclamped history, follow the bottom, pause when scrolled up, and jump back", async () => {
  createFakeCodexWebrtcHarness();
  stubCodexPost("cr_call_scroll");

  renderWindow();
  act(() => {
    useAgentVoiceCallStore.getState().startCall(AGENT, SERVER, { transport: "codex_realtime" });
  });
  await waitFor(() => assert.equal(phase(), "live"));

  // Stream three full turns (more than the legacy 2-line limit).
  act(() => {
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_scroll",
      event: { kind: "transcript_done", role: "user", text: "First turn with a very long sentence that should never be line-clamped." },
    });
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_scroll",
      event: { kind: "transcript_done", role: "assistant", text: "Second turn replying in detail." },
    });
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_scroll",
      event: { kind: "transcript_delta", role: "user", delta: "Third turn still streaming" },
    });
  });

  const scroller = screen.getByTestId("agent-voice-call-captions");
  assert.ok(scroller.textContent?.includes("First turn with a very long sentence"));
  assert.ok(scroller.textContent?.includes("Second turn replying in detail."));
  assert.ok(scroller.textContent?.includes("Third turn still streaming"));
  assert.ok(scroller.querySelector(".line-clamp-2") === null, "captions must not be line-clamped");
  assert.ok(screen.queryByTestId("agent-voice-call-captions-jump") === null, "jump button hidden at bottom");

  // Stub overflow geometry so we can verify auto-follow vs scroll-up pause in jsdom.
  let scrollHeightValue = 360;
  let scrollTopValue = 0;
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 160 });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scrollHeightValue });
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => scrollTopValue,
    set: (value: number) => {
      scrollTopValue = value;
    },
  });

  // Streaming update while following bottom pins scrollTop to scrollHeight.
  scrollHeightValue = 420;
  act(() => {
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_scroll",
      event: { kind: "transcript_delta", role: "user", delta: " with more words." },
    });
  });
  assert.equal(scrollTopValue, 420);
  assert.ok(screen.queryByTestId("agent-voice-call-captions-jump") === null, "jump button stays hidden while following");

  // User scrolls up away from the bottom -> pauses auto-follow and surfaces Back to bottom.
  scrollTopValue = 40;
  fireEvent.scroll(scroller);
  const jumpButton = screen.getByTestId("agent-voice-call-captions-jump");
  assert.ok(jumpButton.textContent?.includes(en["message.chatPanel.backToBottom"]));

  // Incoming caption delta must NOT yank the reader back to the bottom.
  scrollHeightValue = 500;
  act(() => {
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_scroll",
      event: { kind: "transcript_done", role: "user", text: "Third turn still streaming with more words." },
    });
  });
  assert.equal(scrollTopValue, 40);
  assert.ok(screen.getByTestId("agent-voice-call-captions-jump"));

  // Clicking Back to bottom pins to the end, hides the button, and resumes auto-follow.
  fireEvent.click(jumpButton);
  assert.equal(scrollTopValue, 500);
  assert.ok(screen.queryByTestId("agent-voice-call-captions-jump") === null, "jump button hides after jumping back");

  scrollHeightValue = 560;
  act(() => {
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_scroll",
      event: { kind: "transcript_delta", role: "assistant", delta: "Fourth turn following again." },
    });
  });
  assert.equal(scrollTopValue, 560);
});

test("Codex Realtime: useAgentVoiceCallAction gates behind codex_realtime_voice_v0, capability, Codex runtime, and owner/admin/creator", () => {
  const agent = {
    id: AGENT.id,
    name: AGENT.name,
    runtime: "codex",
    machineId: "machine-1",
    status: "active",
    creatorType: "user" as const,
    creatorId: "user-creator",
  };
  useMachineStore.setState({
    machines: [
      { id: "machine-1", status: "online", codexRealtimeVoice: true, voiceWorker: false },
      { id: "machine-2", status: "online", codexRealtimeVoice: false, voiceWorker: true },
      { id: "machine-offline", status: "offline", codexRealtimeVoice: true, voiceWorker: false },
    ],
  } as never);

  // Flag off -> undefined (even for owner on capable machine)
  useServerStore.setState({ current: { id: SERVER, role: "owner" } } as never);
  useAuthStore.setState({ user: { id: "user-owner" } } as never);
  setServerFeatureFlagForTests(SERVER, CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY, false);
  assert.equal(renderHook(() => useAgentVoiceCallAction(agent)).result.current, undefined);

  // Flag on: owner allowed, admin allowed, creator allowed
  setServerFeatureFlagForTests(SERVER, CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY, true);
  assert.equal(typeof renderHook(() => useAgentVoiceCallAction(agent)).result.current, "function");

  useServerStore.setState({ current: { id: SERVER, role: "admin" } } as never);
  useAuthStore.setState({ user: { id: "user-admin" } } as never);
  assert.equal(typeof renderHook(() => useAgentVoiceCallAction(agent)).result.current, "function");

  useServerStore.setState({ current: { id: SERVER, role: "member" } } as never);
  useAuthStore.setState({ user: { id: "user-creator" } } as never);
  assert.equal(typeof renderHook(() => useAgentVoiceCallAction(agent)).result.current, "function");

  // Ordinary non-creator member -> undefined
  useAuthStore.setState({ user: { id: "user-other-member" } } as never);
  assert.equal(renderHook(() => useAgentVoiceCallAction(agent)).result.current, undefined);

  // Guest -> undefined
  useServerStore.setState({ current: { id: SERVER, role: "guest" } } as never);
  useAuthStore.setState({ user: { id: "user-creator" } } as never);
  assert.equal(renderHook(() => useAgentVoiceCallAction(agent)).result.current, undefined);

  // Owner with non-Codex runtime, stopped/deleted/app-managed agent, offline or non-capable machine -> undefined
  useServerStore.setState({ current: { id: SERVER, role: "owner" } } as never);
  useAuthStore.setState({ user: { id: "user-owner" } } as never);
  assert.equal(renderHook(() => useAgentVoiceCallAction({ ...agent, runtime: "claude" })).result.current, undefined);
  assert.equal(renderHook(() => useAgentVoiceCallAction({ ...agent, status: "stopped" })).result.current, undefined);
  assert.equal(renderHook(() => useAgentVoiceCallAction({ ...agent, deletedAt: "2026-11-01T00:00:00.000Z" })).result.current, undefined);
  assert.equal(renderHook(() => useAgentVoiceCallAction({ ...agent, managedByAppInstallId: "install-1" })).result.current, undefined);
  assert.equal(renderHook(() => useAgentVoiceCallAction({ ...agent, machineId: "machine-2" })).result.current, undefined);
  assert.equal(renderHook(() => useAgentVoiceCallAction({ ...agent, machineId: "machine-offline" })).result.current, undefined);
  assert.equal(renderHook(() => useAgentVoiceCallAction(null)).result.current, undefined);
});

test("Codex Realtime WebRTC call exchanges SDP, renders Socket.IO captions, toggles mute/speaker, handles mic loss, and stops once on hang-up", async () => {
  const rtc = createFakeCodexWebrtcHarness();
  const post = stubCodexPost("cr_call_1");

  renderWindow();
  act(() => {
    useAgentVoiceCallStore.getState().startCall(AGENT, SERVER, { transport: "codex_realtime" });
  });

  await waitFor(() => assert.equal(phase(), "live"));
  assert.equal(stateText(), "0:00");
  assert.equal(screen.getByTestId("agent-voice-call-announcement").textContent, en["agent.voice.call.connected"]);
  assert.deepEqual(rtc.dataChannels, ["oai-events"]);
  assert.equal(rtc.getRemoteSdp(), CODEX_ANSWER_SDP);
  assert.deepEqual(
    post.mock.calls.map(([url]) => url),
    [`/agents/${AGENT.id}/codex-realtime/ice-servers`, `/agents/${AGENT.id}/codex-realtime/calls`],
  );
  assert.deepEqual(rtc.pcConfigs, [undefined]);

  // Socket.IO transcript events render live captions (ignoring other callIds) and drive agentSpeaking
  act(() => {
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_other_call",
      event: { kind: "transcript_delta", role: "assistant", delta: "should be ignored" },
    });
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_1",
      event: { kind: "transcript_done", role: "user", text: "Check tests" },
    });
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_1",
      event: { kind: "transcript_delta", role: "assistant", delta: "Checking " },
    });
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_1",
      event: { kind: "transcript_delta", role: "assistant", delta: "your repo." },
    });
  });
  assert.equal(screen.getByTestId("agent-voice-call-name").getAttribute("data-speaking"), "true");
  const captions = captionsText();
  assert.ok(captions.includes("Check tests") && captions.includes("Checking your repo."), captions);
  assert.ok(!captions.includes("should be ignored"), captions);

  act(() => {
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_1",
      event: { kind: "transcript_done", role: "assistant", text: "Checking your repo." },
    });
  });
  assert.equal(screen.getByTestId("agent-voice-call-name").getAttribute("data-speaking"), null);

  // Mute and speaker controls act directly on the local track and remote audio element
  const mute = () => screen.getByTestId("agent-voice-call-mute");
  const sound = () => screen.getByTestId("agent-voice-call-sound");
  fireEvent.click(mute());
  assert.equal(rtc.track.enabled, false);
  assert.equal(mute().getAttribute("aria-pressed"), "true");
  fireEvent.click(sound());
  assert.equal(rtc.audioEl.muted, true);
  assert.equal(sound().getAttribute("aria-pressed"), "true");

  // Mid-call microphone loss surfaces warning banner and disables Mute
  act(() => rtc.track.emitEnded());
  assert.equal(screen.getByTestId("agent-voice-call-mic").textContent, fmt("agent.voice.call.micLive.none", { name: "Wug" }));
  assert.ok(mute().hasAttribute("disabled") || mute().getAttribute("aria-disabled") === "true");

  // Starting a second call while one is live focuses the open window and starts nothing
  act(() => useAgentVoiceCallStore.getState().startCall({ id: "agent-2", name: "Other", avatarUrl: null }, SERVER));
  assert.equal(post.mock.calls.filter(([url]) => String(url).endsWith("/codex-realtime/calls")).length, 1);
  assert.ok(document.activeElement === screen.getByTestId("agent-voice-call-window"));

  // Hang up sends POST .../stop once, stops mic tracks, closes peer connection, and shows no holt feedback
  fireEvent.click(screen.getByTestId("agent-voice-call-hang-up"));
  await waitFor(() => assert.equal(phase(), "ended"));
  assert.equal(rtc.track.stop.mock.calls.length, 1);
  assert.equal(rtc.pc.close.mock.calls.length, 1);
  assert.equal(
    post.mock.calls.filter(([url]) => String(url).endsWith("/codex-realtime/calls/cr_call_1/stop")).length,
    1,
  );
  assert.ok(screen.queryByTestId("agent-voice-call-feedback") === null);
  // Codex Realtime v0 does not write a DM call record, so the ended card must omit the DM-record note.
  assert.ok(screen.queryByTestId("agent-voice-call-notes") === null, "no DM call-record note for Codex Realtime");

  fireEvent.click(screen.getByTestId("agent-voice-call-close"));
  assert.ok(screen.queryByTestId("agent-voice-call-window") === null);
});

test("Codex Realtime playback unlock, reconnect, lost connection, and remote Socket.IO close work cleanly", async () => {
  const rtc = createFakeCodexWebrtcHarness({ playRejects: true });
  const post = stubCodexPost("cr_call_2");

  renderWindow();
  act(() => useAgentVoiceCallStore.getState().startCall(AGENT, SERVER));
  await waitFor(() => assert.equal(phase(), "live"));

  // Autoplay blocked -> Sound button unlocks playback
  await waitFor(() => assert.ok(notesText().includes(fmt("agent.voice.call.playbackBlocked", { name: "Wug" }))));
  fireEvent.click(screen.getByTestId("agent-voice-call-sound"));
  await waitFor(() => assert.equal(rtc.audioEl.play.mock.calls.length, 2));

  // WebRTC disconnected -> reconnecting, then remote Socket.IO closed -> ended without redundant /stop
  act(() => {
    rtc.pc.connectionState = "disconnected";
    rtc.pc.onconnectionstatechange?.();
  });
  assert.equal(stateText(), en["agent.voice.call.reconnecting"]);

  act(() => {
    emitSocketCodexEvent({
      agentId: AGENT.id,
      callId: "cr_call_2",
      event: { kind: "closed", reason: "computer_disconnected" },
    });
  });

  await waitFor(() => assert.equal(phase(), "ended"));
  assert.equal(rtc.pc.close.mock.calls.length, 1);
  assert.equal(post.mock.calls.filter(([url]) => String(url).endsWith("/stop")).length, 0);
});

test("Codex Realtime peer connection failure ends the call as lost and notifies stop once", async () => {
  const rtc = createFakeCodexWebrtcHarness();
  const post = stubCodexPost("cr_call_lost");

  renderWindow();
  act(() => useAgentVoiceCallStore.getState().startCall(AGENT, SERVER));
  await waitFor(() => assert.equal(phase(), "live"));

  act(() => {
    rtc.pc.connectionState = "failed";
    rtc.pc.onconnectionstatechange?.();
  });

  await waitFor(() => assert.equal(phase(), "ended"));
  assert.ok(notesText().includes(en["agent.voice.call.connectionLost"]), notesText());
  assert.ok(!notesText().includes(fmt("agent.voice.call.record", { name: "Wug" })), notesText());
  assert.equal(post.mock.calls.filter(([url]) => String(url).endsWith("/codex-realtime/calls/cr_call_lost/stop")).length, 1);
});

test("Codex Realtime microphone permission refusal fails cleanly without posting SDP", async () => {
  createFakeCodexWebrtcHarness({
    getUserMediaError: Object.assign(new Error("denied"), { name: "NotAllowedError" }),
  });
  const post = stubCodexPost();

  renderWindow();
  act(() => useAgentVoiceCallStore.getState().startCall(AGENT, SERVER));

  await waitFor(() => assert.equal(phase(), "failed"));
  assert.equal(useAgentVoiceCallStore.getState().call?.problem, "mic_permission");
  assert.equal(notesText(), en["agent.voice.call.mic.permission"]);
  assert.equal(post.mock.calls.length, 0);
});

test("Codex Realtime refusal codes (agent_offline) render failed phase cleanly", async () => {
  createFakeCodexWebrtcHarness();
  vi.spyOn(api, "post").mockImplementation(async (url: string) => {
    if (url.endsWith("/codex-realtime/ice-servers")) {
      return { data: { iceServers: [], expiresAt: null } } as never;
    }
    throw { response: { status: 409, data: { code: "agent_offline" } } };
  });

  renderWindow();
  act(() => {
    useAgentVoiceCallStore.getState().startCall(AGENT, SERVER, { transport: "codex_realtime" });
  });

  await waitFor(() => assert.equal(phase(), "failed"));
  assert.equal(useAgentVoiceCallStore.getState().call?.problem, "agent_offline");
  assert.equal(notesText(), fmt("agent.voice.call.problem.agentOffline", { name: "Wug" }));
});

test("Codex Realtime passes server-issued TURN iceServers to RTCPeerConnection before gathering candidates", async () => {
  const turnServer = {
    urls: [
      "stun:stun.cloudflare.com:3478",
      "turn:turn.cloudflare.com:3478?transport=udp",
      "turns:turn.cloudflare.com:443?transport=tcp",
    ],
    username: "cf-u1",
    credential: "cf-c1",
  };
  const rtcWithTurn = createFakeCodexWebrtcHarness();
  const postWithTurn = stubCodexPost("cr_call_turn", { iceServers: [turnServer] });

  renderWindow();
  act(() => {
    useAgentVoiceCallStore.getState().startCall(AGENT, SERVER, { transport: "codex_realtime" });
  });

  await waitFor(() => assert.equal(phase(), "live"));
  assert.deepEqual(rtcWithTurn.pcConfigs, [{ iceServers: [turnServer] }]);
  assert.deepEqual(
    postWithTurn.mock.calls.map(([url]) => url),
    [`/agents/${AGENT.id}/codex-realtime/ice-servers`, `/agents/${AGENT.id}/codex-realtime/calls`],
  );
});

test("Codex Realtime degrades cleanly to direct WebRTC when /ice-servers returns 404 on an older server", async () => {
  const rtcFallback = createFakeCodexWebrtcHarness();
  const postFallback = stubCodexPost("cr_call_direct", {
    iceServersError: { response: { status: 404, data: { code: "not_found" } } },
  });

  renderWindow();
  act(() => {
    useAgentVoiceCallStore.getState().startCall(AGENT, SERVER, { transport: "codex_realtime" });
  });

  await waitFor(() => assert.equal(phase(), "live"));
  assert.deepEqual(rtcFallback.pcConfigs, [undefined]);
  assert.deepEqual(
    postFallback.mock.calls.map(([url]) => url),
    [`/agents/${AGENT.id}/codex-realtime/ice-servers`, `/agents/${AGENT.id}/codex-realtime/calls`],
  );
});

test("logging out during an active Codex Realtime call stops the session and closes the window", async () => {
  window.localStorage.setItem("slock_access_token", "token-1");
  useAuthStore.setState({ user: { id: "user-1", name: "olive" }, accessToken: "token-1", refreshToken: null } as never);
  const rtc = createFakeCodexWebrtcHarness();
  const post = stubCodexPost("cr_call_logout");

  renderWindow();
  act(() => useAgentVoiceCallStore.getState().startCall(AGENT, SERVER));
  await waitFor(() => assert.equal(phase(), "live"));

  act(() => useAuthStore.getState().logout());
  assert.equal(rtc.pc.close.mock.calls.length, 1);
  assert.equal(
    post.mock.calls.filter(([url]) => String(url).endsWith("/codex-realtime/calls/cr_call_logout/stop")).length,
    1,
  );
  assert.equal(useAgentVoiceCallStore.getState().call, null);
  assert.ok(screen.queryByTestId("agent-voice-call-window") === null);
});
