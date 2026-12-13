/**
 * Experimental Codex Realtime WebRTC voice calls (#oar-raft:#97):
 * Browser-side SDP signaling and direct WebRTC media session controller.
 *
 * The browser acquires the microphone, creates an RTCPeerConnection with an
 * audio track + `oai-events` DataChannel, exchanges SDP offer/answer through
 * Raft Server (`POST /api/agents/:id/codex-realtime/calls`), plays the remote
 * audio track, and listens for caller-scoped caption/close events on Socket.IO
 * (`agent:codex_realtime:event`).
 */
import { AGENT_CODEX_REALTIME_SOCKET_EVENT } from "@botiverse/raft-shared";
import type {
  AgentCodexRealtimeCallStarted,
  AgentCodexRealtimeIceServer,
  AgentCodexRealtimeIceServersResponse,
  AgentCodexRealtimeRefusalCode,
  AgentCodexRealtimeSocketEvent,
} from "@botiverse/raft-shared";
import api from "../../api/client";
import { getSocket, onSocketCreated } from "../../api/socket";
import { RUNTIME_API_BASE } from "../../runtimeEndpoints";
import { useAuthStore } from "../../store/authStore";
import type { AgentVoiceCallProblem, EndReason, MicBlocked } from "./agentVoiceCallClient";
import type { AgentVoiceCaption } from "./agentVoiceCallStore";

const ICE_GATHER_TIMEOUT_MS = 2_000;
const ICE_GATHER_WITH_TURN_TIMEOUT_MS = 3_000;

const CODEX_REFUSALS: Record<AgentCodexRealtimeRefusalCode, AgentVoiceCallProblem> = {
  agent_offline: "agent_offline",
  unsupported_runtime: "unsupported_runtime",
  call_in_progress: "unavailable",
  auth_error: "unavailable",
  timed_out: "failed",
  voice_call_unavailable: "unavailable",
};

/** Map a Codex Realtime start-route error into the call window's problem vocabulary. */
export function codexRealtimeProblemOf(error: unknown): AgentVoiceCallProblem {
  const response = (error as { response?: { status?: unknown; data?: { code?: unknown } } } | null)?.response;
  if (response?.status === 404) return "not_allowed";
  if (response?.status === 429) return "rate_limited";
  const code = response?.data?.code;
  if (response?.status === 409 && typeof code === "string" && Object.hasOwn(CODEX_REFUSALS, code)) {
    return CODEX_REFUSALS[code as AgentCodexRealtimeRefusalCode];
  }
  return "failed";
}

function mapMediaErrorToMicBlocked(error: unknown): MicBlocked {
  const name = typeof (error as { name?: unknown } | null)?.name === "string"
    ? (error as { name: string }).name
    : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return "permission";
  if (name === "NotReadableError" || name === "AbortError" || name === "TrackStartError") return "busy";
  return "none";
}

function readStartedAnswer(body: unknown): AgentCodexRealtimeCallStarted | null {
  if (!body || typeof body !== "object") return null;
  const fields = body as { callId?: unknown; sdp?: unknown; realtimeSessionId?: unknown };
  if (typeof fields.callId !== "string" || !fields.callId || typeof fields.sdp !== "string" || !fields.sdp) {
    return null;
  }
  const realtimeSessionId = typeof fields.realtimeSessionId === "string" ? fields.realtimeSessionId : null;
  return { callId: fields.callId, sdp: fields.sdp, realtimeSessionId };
}

function readIceServersResponse(body: unknown): AgentCodexRealtimeIceServersResponse {
  if (!body || typeof body !== "object") return { iceServers: [], expiresAt: null };
  const fields = body as { iceServers?: unknown; expiresAt?: unknown };
  const rawList = Array.isArray(fields.iceServers) ? fields.iceServers : [];
  const iceServers: AgentCodexRealtimeIceServer[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as { urls?: unknown; username?: unknown; credential?: unknown };
    const urls = Array.isArray(record.urls)
      ? record.urls.filter((u): u is string => typeof u === "string" && u.length > 0)
      : typeof record.urls === "string" && record.urls.length > 0
        ? [record.urls]
        : [];
    if (urls.length === 0) continue;
    const server: AgentCodexRealtimeIceServer = { urls };
    if (typeof record.username === "string" && record.username.length > 0) server.username = record.username;
    if (typeof record.credential === "string" && record.credential.length > 0) server.credential = record.credential;
    iceServers.push(server);
  }
  const expiresAt = typeof fields.expiresAt === "string" && fields.expiresAt.length > 0 ? fields.expiresAt : null;
  return { iceServers, expiresAt };
}

function onServer(serverId: string) {
  return { headers: { "X-Server-Id": serverId } };
}

export async function fetchCodexRealtimeIceServers(
  agentId: string,
  serverId: string,
  signal?: AbortSignal,
): Promise<AgentCodexRealtimeIceServersResponse> {
  const response = await api.post<unknown>(
    `/agents/${encodeURIComponent(agentId)}/codex-realtime/ice-servers`,
    {},
    { ...onServer(serverId), ...(signal ? { signal } : {}) },
  );
  return readIceServersResponse(response.data);
}

export async function startCodexRealtimeCall(
  agentId: string,
  serverId: string,
  sdp: string,
  signal?: AbortSignal,
): Promise<AgentCodexRealtimeCallStarted> {
  const response = await api.post<unknown>(
    `/agents/${encodeURIComponent(agentId)}/codex-realtime/calls`,
    { sdp },
    { ...onServer(serverId), ...(signal ? { signal } : {}) },
  );
  const parsed = readStartedAnswer(response.data);
  if (!parsed) throw new Error("Incomplete Codex Realtime start response.");
  return parsed;
}

export async function stopCodexRealtimeCall(agentId: string, callId: string, serverId: string): Promise<void> {
  await api.post(
    `/agents/${encodeURIComponent(agentId)}/codex-realtime/calls/${encodeURIComponent(callId)}/stop`,
    {},
    onServer(serverId),
  );
}

function stopCodexRealtimeCallKeepalive(agentId: string, callId: string, serverId: string): void {
  if (typeof fetch !== "function") return;
  const token = useAuthStore.getState().accessToken;
  const url = `${RUNTIME_API_BASE}/agents/${encodeURIComponent(agentId)}/codex-realtime/calls/${encodeURIComponent(callId)}/stop`;
  void fetch(url, {
    method: "POST",
    keepalive: true,
    headers: {
      "X-Server-Id": serverId,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  }).catch(() => undefined);
}

export interface CodexRealtimeSessionHandle {
  callId: string;
  playbackBlocked: boolean;
  mute: (muted: boolean) => void;
  speaker: (enabled: boolean) => void;
  unlockPlayback: () => Promise<void>;
  leave: () => Promise<void>;
}

export interface CodexRealtimeConnectCallbacks {
  onStarted: (callId: string) => void;
  onState: (state: "live" | "reconnecting" | "ended", reason?: EndReason) => void;
  onSpeaking: (agentSpeaking: boolean) => void;
  onMicBlocked: (blocked: MicBlocked | null) => void;
  onPlaybackBlocked: (blocked: boolean) => void;
  onCaption: (line: AgentVoiceCaption) => void;
}

export interface CodexRealtimeWebrtcDeps {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createPeerConnection?: (configuration?: RTCConfiguration) => RTCPeerConnection;
  createAudioElement?: () => HTMLAudioElement;
  iceGatherTimeoutMs?: number;
}

let testDepsOverride: CodexRealtimeWebrtcDeps | null = null;

/** Test seam: override browser WebRTC/media primitives in DOM behavior tests. */
export function setCodexRealtimeWebrtcDepsForTests(deps: CodexRealtimeWebrtcDeps | null): void {
  testDepsOverride = deps;
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number, signal: AbortSignal): Promise<void> {
  if (pc.iceGatheringState === "complete" || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener?.("icegatheringstatechange", onStateChange);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener?.("icegatheringstatechange", onStateChange);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export class CodexRealtimeMicError extends Error {
  readonly blocked: MicBlocked;
  constructor(blocked: MicBlocked) {
    super(`Microphone unavailable (${blocked})`);
    this.blocked = blocked;
  }
}

export async function connectCodexRealtimeWebrtc(options: {
  agentId: string;
  serverId: string;
  signal: AbortSignal;
  callbacks: CodexRealtimeConnectCallbacks;
}): Promise<CodexRealtimeSessionHandle> {
  const deps = testDepsOverride ?? {};
  const getUserMedia = deps.getUserMedia
    ?? (typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia
      ? (constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints)
      : null);
  const createPeerConnection = deps.createPeerConnection
    ?? (typeof RTCPeerConnection === "function"
      ? (configuration?: RTCConfiguration) => new RTCPeerConnection(configuration)
      : null);
  if (!getUserMedia || !createPeerConnection) {
    throw new Error("WebRTC voice calls are not supported in this browser.");
  }

  let localStream: MediaStream;
  try {
    localStream = await getUserMedia({ audio: true });
  } catch (err) {
    throw new CodexRealtimeMicError(mapMediaErrorToMicBlocked(err));
  }

  const audioTracks = localStream.getAudioTracks();
  if (audioTracks.length === 0) {
    for (const track of localStream.getTracks()) track.stop();
    throw new CodexRealtimeMicError("none");
  }

  if (options.signal.aborted) {
    for (const track of localStream.getTracks()) track.stop();
    throw new DOMException("Aborted", "AbortError");
  }

  let iceServers: AgentCodexRealtimeIceServer[] = [];
  try {
    const fetched = await fetchCodexRealtimeIceServers(options.agentId, options.serverId, options.signal);
    iceServers = fetched.iceServers;
  } catch (err) {
    if (options.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      for (const track of localStream.getTracks()) track.stop();
      throw err;
    }
    // Older servers (404) or transient TURN lookup failures degrade smoothly to
    // direct WebRTC; authorization/offline refusals still surface on POST /calls.
    iceServers = [];
  }

  if (options.signal.aborted) {
    for (const track of localStream.getTracks()) track.stop();
    throw new DOMException("Aborted", "AbortError");
  }

  const pc = createPeerConnection(iceServers.length > 0 ? { iceServers } : undefined);
  const audioEl = deps.createAudioElement
    ? deps.createAudioElement()
    : (typeof document !== "undefined" ? document.createElement("audio") : null);
  if (audioEl) {
    audioEl.autoplay = true;
    (audioEl as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
  }

  let closed = false;
  let callId = "";
  let playbackBlocked = false;
  let speakerEnabled = true;
  let unsubSocketCreated: (() => void) | null = null;
  let attachedSocket: ReturnType<typeof getSocket> | null = null;
  let captionSeq = 0;
  const openCaptionByRole = new Map<string, { id: string; text: string }>();

  const onSocketEvent = (payload: AgentCodexRealtimeSocketEvent) => {
    if (closed || !payload || payload.agentId !== options.agentId || payload.callId !== callId) return;
    const ev = payload.event;
    if (ev.kind === "transcript_delta") {
      const roleKey = ev.role === "user" ? "user" : "agent";
      const mine = roleKey === "user";
      const current = openCaptionByRole.get(roleKey) ?? { id: `cr-cap-${++captionSeq}`, text: "" };
      current.text += ev.delta;
      openCaptionByRole.set(roleKey, current);
      if (!mine) options.callbacks.onSpeaking(true);
      options.callbacks.onCaption({ id: current.id, mine, text: current.text, final: false });
      return;
    }
    if (ev.kind === "transcript_done") {
      const roleKey = ev.role === "user" ? "user" : "agent";
      const mine = roleKey === "user";
      const current = openCaptionByRole.get(roleKey);
      const id = current?.id ?? `cr-cap-${++captionSeq}`;
      openCaptionByRole.delete(roleKey);
      if (!mine) options.callbacks.onSpeaking(false);
      options.callbacks.onCaption({ id, mine, text: ev.text, final: true });
      return;
    }
    if (ev.kind === "closed") {
      options.callbacks.onSpeaking(false);
      void cleanup();
      options.callbacks.onState("ended", "closed");
    }
  };

  const attachSocketListener = (socket: ReturnType<typeof getSocket>) => {
    if (attachedSocket && attachedSocket !== socket) {
      attachedSocket.off(AGENT_CODEX_REALTIME_SOCKET_EVENT, onSocketEvent);
    }
    attachedSocket = socket;
    socket.on(AGENT_CODEX_REALTIME_SOCKET_EVENT, onSocketEvent);
  };

  const onTrackEnded = () => {
    if (!closed) options.callbacks.onMicBlocked("none");
  };
  for (const track of audioTracks) {
    track.addEventListener?.("ended", onTrackEnded);
  }

  const onPageHide = () => {
    if (!closed && callId) {
      stopCodexRealtimeCallKeepalive(options.agentId, callId, options.serverId);
    }
  };

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onPageHide);
    }
    if (attachedSocket) {
      attachedSocket.off(AGENT_CODEX_REALTIME_SOCKET_EVENT, onSocketEvent);
      attachedSocket = null;
    }
    unsubSocketCreated?.();
    unsubSocketCreated = null;
    for (const track of audioTracks) {
      track.removeEventListener?.("ended", onTrackEnded);
    }
    for (const track of localStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped track errors.
      }
    }
    if (audioEl) {
      try {
        audioEl.pause?.();
        audioEl.srcObject = null;
      } catch {
        // Ignore teardown errors on detached audio element.
      }
    }
    try {
      pc.close();
    } catch {
      // Ignore already-closed peer connection.
    }
  };

  try {
    for (const track of audioTracks) {
      pc.addTrack(track, localStream);
    }
    // Codex Realtime expects the `oai-events` DataChannel in the offer SDP.
    pc.createDataChannel("oai-events");

    pc.ontrack = (event: RTCTrackEvent) => {
      if (closed || !audioEl) return;
      const stream = event.streams?.[0] ?? (typeof MediaStream === "function" ? new MediaStream([event.track]) : null);
      if (!stream) return;
      audioEl.srcObject = stream;
      audioEl.muted = !speakerEnabled;
      const playResult = audioEl.play?.();
      if (playResult && typeof playResult.then === "function") {
        void playResult.then(() => {
          if (playbackBlocked) {
            playbackBlocked = false;
            options.callbacks.onPlaybackBlocked(false);
          }
        }).catch(() => {
          playbackBlocked = true;
          options.callbacks.onPlaybackBlocked(true);
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (closed) return;
      const state = pc.connectionState;
      if (state === "connected") {
        options.callbacks.onState("live");
      } else if (state === "disconnected") {
        options.callbacks.onState("reconnecting");
      } else if (state === "failed" || state === "closed") {
        void cleanup();
        options.callbacks.onState("ended", "lost");
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const gatherTimeoutMs = deps.iceGatherTimeoutMs
      ?? (iceServers.length > 0 ? ICE_GATHER_WITH_TURN_TIMEOUT_MS : ICE_GATHER_TIMEOUT_MS);
    await waitForIceGathering(pc, gatherTimeoutMs, options.signal);

    if (options.signal.aborted) {
      await cleanup();
      throw new DOMException("Aborted", "AbortError");
    }

    const offerSdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
    const started = await startCodexRealtimeCall(options.agentId, options.serverId, offerSdp, options.signal);
    callId = started.callId;
    options.callbacks.onStarted(callId);

    if (options.signal.aborted) {
      await cleanup();
      throw new DOMException("Aborted", "AbortError");
    }

    attachSocketListener(getSocket());
    unsubSocketCreated = onSocketCreated((socket) => {
      if (!closed) attachSocketListener(socket);
    });
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", onPageHide);
    }

    await pc.setRemoteDescription({ type: "answer", sdp: started.sdp });

    return {
      callId,
      get playbackBlocked() {
        return playbackBlocked;
      },
      mute: (muted: boolean) => {
        for (const track of audioTracks) track.enabled = !muted;
      },
      speaker: (enabled: boolean) => {
        speakerEnabled = enabled;
        if (audioEl) audioEl.muted = !enabled;
      },
      unlockPlayback: async () => {
        if (!audioEl) return;
        await audioEl.play?.();
        playbackBlocked = false;
        options.callbacks.onPlaybackBlocked(false);
      },
      leave: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
