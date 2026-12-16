// Agent voice calls (experimental Codex Realtime WebRTC, #oar-raft:#97): the
// one call this tab is on, for the call window (AgentVoiceCallWindow, mounted
// once at the app root). A Call button asks for a call; while one is on, the
// ask only brings its window forward. The WebRTC session handle lives beside
// the store, never in it.
//
// starting (POST …/codex-realtime/calls) → connecting → live ⇄ reconnecting →
// ended (how long it lasted, and why: the person left, the server closed it,
// the line was lost); or failed, with why. Hanging up before the call is live
// just closes the window. The server hears the stop once, unless it closed the
// session itself.
import { create } from "zustand";
import type { AgentVoiceCallId } from "@botiverse/raft-shared";
import type { AgentVoiceCallProblem, EndReason, MicBlocked } from "./agentVoiceCallClient";
import {
  CodexRealtimeMicError,
  codexRealtimeProblemOf,
  connectCodexRealtimeWebrtc,
  stopCodexRealtimeCall,
} from "./codexRealtimeCallClient";
import type { CodexRealtimeSessionHandle } from "./codexRealtimeCallClient";

export type AgentVoiceCallTransport = "codex_realtime";

export type AgentVoiceCallPhase = "starting" | "connecting" | "live" | "reconnecting" | "ended" | "failed";

export type AgentVoiceCallee = { id: string; name: string; avatarUrl: string | null };

/** One caption line: its id, whether the person said it, what, and whether it is finished. */
export type AgentVoiceCaption = { id: string; mine: boolean; text: string; final: boolean };

export type AgentVoiceCall = {
  /** Optional call id for UI fixtures / future post-call feedback. */
  callId?: AgentVoiceCallId | null;
  /** Transport backing this call: experimental Codex Realtime WebRTC (#oar-raft:#97). */
  transport?: AgentVoiceCallTransport;
  agent: AgentVoiceCallee;
  serverId: string;
  phase: AgentVoiceCallPhase;
  /** When the call first went live (ms), for the timer. */
  liveSince: number | null;
  /** How long it lasted, once ended. */
  durationMs: number | null;
  /** Why the call ended: the person left, the server closed it, or the line was lost. */
  endReason: EndReason | null;
  problem: AgentVoiceCallProblem | null;
  /** Why the microphone isn't sending, during the call. */
  micBlocked: MicBlocked | null;
  muted: boolean;
  speakerOff: boolean;
  /** The browser holds the agent's voice back until a click (unlockPlayback). */
  playbackBlocked: boolean;
  agentSpeaking: boolean;
  /** Recent caption lines from this call, in chronological order (bounded). */
  captions: AgentVoiceCaption[];
};

type AgentVoiceCallState = {
  call: AgentVoiceCall | null;
  startCall: (agent: AgentVoiceCallee, serverId: string, options?: { transport?: AgentVoiceCallTransport }) => void;
  hangUp: () => void;
  /** Takes an ended or failed call's window down. */
  close: () => void;
  toggleMute: () => void;
  toggleSpeaker: () => void;
  unlockPlayback: () => void;
};

/** The live part of the current call, outside React state. */
type Session = {
  agentId: string;
  serverId: string;
  transport: AgentVoiceCallTransport;
  abort: AbortController;
  codexCallId: string | null;
  codexSession: CodexRealtimeSessionHandle | null;
  /** Caption ids already finished: a late unfinished message for one of them is ignored (bounded). */
  finishedCaptions: Set<string>;
  /** The person's Mute and Sound choices, applied once connected. */
  muted: boolean;
  speakerOff: boolean;
  done: boolean;
  hungUp: boolean;
};

/** How a call ends: why it ended, why it failed, and whether the window just goes (hung up before it was live). */
type Ending = { reason?: EndReason; problem?: AgentVoiceCallProblem; dismiss?: boolean };

let session: Session | null = null;
/** The call window's element (AgentVoiceCallCard's ref), focused when a Call button is pressed during a call. */
let windowElement: HTMLElement | null = null;

export function setAgentVoiceCallWindow(element: HTMLElement | null): void {
  windowElement = element;
}

/** How many caption lines a call keeps in memory for the scrollable transcript view. */
export const MAX_CAPTIONS_KEPT = 200;
/** How many finished caption ids a call remembers (far more than a late unfinished message trails by). */
const FINISHED_CAPTIONS_KEPT = 200;

function micProblem(blocked: MicBlocked): AgentVoiceCallProblem {
  return blocked === "permission" ? "mic_permission" : blocked === "busy" ? "mic_busy" : "mic_none";
}

/**
 * The captions with one more message: it replaces the line with its id (the
 * whole text so far, or the finished line); a finished line with empty text
 * withdraws its line, and an unfinished one with empty text changes nothing.
 * Keeps up to `MAX_CAPTIONS_KEPT` most recent lines.
 */
export function withCaption(lines: AgentVoiceCaption[], line: AgentVoiceCaption): AgentVoiceCaption[] {
  if (line.text === "") return line.final ? lines.filter((earlier) => earlier.id !== line.id) : lines;
  const at = lines.findIndex((earlier) => earlier.id === line.id);
  const next = at === -1 ? [...lines, line] : lines.map((earlier, index) => (index === at ? line : earlier));
  return next.length > MAX_CAPTIONS_KEPT ? next.slice(-MAX_CAPTIONS_KEPT) : next;
}

/** A call's length as m:ss (mm:ss from ten minutes). */
export function formatCallClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export const useAgentVoiceCallStore = create<AgentVoiceCallState>((set, get) => {
  /** Change the current call, only while `s` is still the session it belongs to. */
  const update = (s: Session, change: Partial<AgentVoiceCall> | ((call: AgentVoiceCall) => Partial<AgentVoiceCall>)) => {
    if (session !== s) return;
    const call = get().call;
    if (!call) return;
    set({ call: { ...call, ...(typeof change === "function" ? change(call) : change) } });
  };

  const tellServer = (s: Session) => {
    if (s.hungUp || !s.codexCallId) return;
    s.hungUp = true;
    void stopCodexRealtimeCall(s.agentId, s.codexCallId, s.serverId).catch(() => undefined);
  };

  /**
   * The one way out of a call: leave the session, tell the server (not when it
   * closed the call itself: a stop racing its end would be redundant), and say
   * how it went, or take the window down.
   */
  const finish = (s: Session, ending: Ending = {}) => {
    if (s.done) return;
    s.done = true;
    s.abort.abort();
    void s.codexSession?.leave().catch(() => undefined);
    if (ending.reason !== "closed") tellServer(s);
    if (ending.dismiss) {
      if (session === s) {
        session = null;
        set({ call: null });
      }
      return;
    }
    const quiet = { agentSpeaking: false, playbackBlocked: false, micBlocked: null, endReason: ending.reason ?? null };
    update(s, (call) => (call.liveSince !== null && !ending.problem
      ? { ...quiet, phase: "ended", durationMs: Date.now() - call.liveSince }
      : { ...quiet, phase: "failed", problem: ending.problem ?? "failed" }));
  };

  const runCodexRealtime = async (s: Session) => {
    try {
      const handle = await connectCodexRealtimeWebrtc({
        agentId: s.agentId,
        serverId: s.serverId,
        signal: s.abort.signal,
        callbacks: {
          onStarted: (callId) => {
            s.codexCallId = callId;
            if (s.done) {
              tellServer(s);
              return;
            }
            update(s, { phase: "connecting" });
          },
          onState: (state, reason) => {
            if (state === "ended") finish(s, { reason: reason ?? "lost" });
            else if (state === "live") update(s, (call) => ({ phase: "live", liveSince: call.liveSince ?? Date.now() }));
            else if (state === "reconnecting") update(s, { phase: "reconnecting" });
          },
          onSpeaking: (agentSpeaking) => update(s, { agentSpeaking }),
          onMicBlocked: (micBlocked) => update(s, { micBlocked }),
          onPlaybackBlocked: (playbackBlocked) => update(s, { playbackBlocked }),
          onCaption: (line) => {
            if (!line.final && s.finishedCaptions.has(line.id)) return;
            if (line.final) {
              s.finishedCaptions.add(line.id);
              if (s.finishedCaptions.size > FINISHED_CAPTIONS_KEPT) {
                s.finishedCaptions.delete(s.finishedCaptions.values().next().value as string);
              }
            }
            update(s, (call) => ({ captions: withCaption(call.captions, line) }));
          },
        },
      });
      if (s.done) {
        void handle.leave().catch(() => undefined);
        return;
      }
      s.codexSession = handle;
      if (s.muted) handle.mute(true);
      if (s.speakerOff) handle.speaker(false);
      update(s, (call) => ({
        phase: "live",
        liveSince: call.liveSince ?? Date.now(),
        playbackBlocked: handle.playbackBlocked,
      }));
    } catch (error) {
      if (s.done) return;
      const problem = error instanceof CodexRealtimeMicError
        ? micProblem(error.blocked)
        : codexRealtimeProblemOf(error);
      finish(s, { problem });
    }
  };

  return {
    call: null,
    startCall: (agent, serverId, options) => {
      const current = get().call;
      if (current && current.phase !== "ended" && current.phase !== "failed") {
        windowElement?.focus();
        return;
      }
      const transport: AgentVoiceCallTransport = options?.transport ?? "codex_realtime";
      const s: Session = {
        agentId: agent.id,
        serverId,
        transport,
        abort: new AbortController(),
        codexCallId: null,
        codexSession: null,
        finishedCaptions: new Set(),
        muted: false,
        speakerOff: false,
        done: false,
        hungUp: false,
      };
      session = s;
      set({
        call: {
          callId: null,
          transport,
          agent,
          serverId,
          phase: "starting",
          liveSince: null,
          durationMs: null,
          endReason: null,
          problem: null,
          micBlocked: null,
          muted: false,
          speakerOff: false,
          playbackBlocked: false,
          agentSpeaking: false,
          captions: [],
        },
      });
      void runCodexRealtime(s);
    },
    hangUp: () => {
      const s = session;
      const call = get().call;
      // Not live yet: no call to sum up, the window goes.
      if (s && call) finish(s, { reason: "left", dismiss: call.liveSince === null });
    },
    close: () => {
      const call = get().call;
      if (call && (call.phase === "ended" || call.phase === "failed")) {
        session = null;
        set({ call: null });
      }
    },
    toggleMute: () => {
      const s = session;
      if (!s || s.done) return;
      s.muted = !s.muted;
      s.codexSession?.mute(s.muted);
      update(s, { muted: s.muted });
    },
    toggleSpeaker: () => {
      const s = session;
      if (!s || s.done) return;
      s.speakerOff = !s.speakerOff;
      s.codexSession?.speaker(!s.speakerOff);
      update(s, { speakerOff: s.speakerOff });
    },
    unlockPlayback: () => {
      void session?.codexSession?.unlockPlayback().catch(() => undefined);
    },
  };
});
