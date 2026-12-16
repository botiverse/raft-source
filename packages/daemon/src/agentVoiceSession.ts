// #proj-raft-computer:#180: persistent voice sessions for Claude agents, one
// per (agent, asker).
//
// A side question (agentSideAsk.ts) used to fork the agent's live session for
// every question and throw the fork away. Now each person who asks gets a
// voice session of their own with this agent, which is kept, so their later
// questions find it warm:
// - their first question: `--resume <agent session> --fork-session
//   --session-id <new id>`; the daemon picks the id, so it knows the session
//   even when the turn times out;
// - their later questions: `--resume <their voice session>`, the question
//   preceded by a short catch-up of what the agent's session did since their
//   last question (its transcript entries after the last one seen, bounded);
// - rebuilt (forked again) when the voice session is too long or gone, the
//   catch-up would be too long or cannot be placed, the agent's session is
//   another one, the agent's runtime or workspace is another one, or it was
//   evicted to keep the agent at VOICE_SESSIONS_MAX_PER_AGENT.
//
// One session per asker, never shared: a call is as private as a DM, so
// nothing one caller says or is told reaches another caller (Archer, #180).
// A request without the asker's id (an older server) gets the old throwaway
// fork (`--no-session-persistence`), which shares nothing either.
//
// The records live in the agent's daemon-side state directory
// (`.agent-state/<agent>/voice-sessions.json`, agentStateFiles.ts), never in
// its workspace, so they survive daemon and agent restarts and the agent
// cannot redirect them. Askers are keyed by a hash of their user id. A
// migration does not carry that directory, so a moved agent starts new voice
// sessions; a deleted agent's are removed with it, and any left idle for
// VOICE_SESSION_IDLE_EXPIRY_MS are dropped by the daemon's sweep.
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { AGENT_STATE_DIR_NAME, agentStateDir, agentStateFile, readPlainSmallFile, writeAgentStateText } from "./agentStateFiles";
import { SIDE_ASK_FORK_MAX_CONTEXT_TOKENS } from "./agentSideAsk";
import { resolveRuntimeSessionRef } from "./drivers/index";
import { maskSecrets, readTranscriptTailLines } from "./wakeBriefingPanel";
import { readRuntimeSessionResumeFacts } from "./wakeSessionRecycle";

export const VOICE_SESSION_STATE_FILE = "voice-sessions.json";
const STORE_MAX_BYTES = 64 * 1024;
/** Voice sessions kept per agent; past it the least recently used one is evicted. */
export const VOICE_SESSIONS_MAX_PER_AGENT = 5;
/** Eviction tombstones kept per agent (so a returning asker's new session reads `evicted`). */
const VOICE_EVICTED_MAX = 64;
/** The catch-up's cap (~6k tokens); past it the voice session is forked again instead. */
export const VOICE_CATCHUP_MAX_CHARS = 24_000;
/** How much of the agent's transcript is searched for the last entry seen. */
const CATCHUP_TAIL_BYTES = 4 * 1024 * 1024;

export type VoiceSessionMode = "new" | "reused" | "rebuilt";
export type VoiceRebuildReason = "too_long" | "moved" | "runtime_changed" | "session_lost" | "source_changed" | "evicted";

/** One asker's voice session with this agent. */
export interface VoiceSessionRecord {
  runtime: string;
  /** The agent's workspace the session was made in (Claude keys sessions by it). */
  workspaceDir: string;
  voiceSessionId: string;
  /** The agent's session the voice session was forked from and caught up with. */
  sourceSessionId: string;
  /** The `uuid` of the last agent transcript entry the voice session has seen. */
  lastSeenEntry: string | null;
  createdAt: number;
  lastUsedAt: number;
  /** Its last resume failed: forked again next time. */
  lost?: true;
}

/** An agent's voice sessions by asker key, and when evicted askers were evicted. */
export interface VoiceSessionStore {
  sessions: Record<string, VoiceSessionRecord>;
  evicted: Record<string, number>;
}

export interface VoiceCatchup {
  text: string;
  entries: number;
  /** An estimate: characters / 4. */
  tokens: number;
}

export interface VoiceSessionPlan {
  mode: VoiceSessionMode;
  rebuildReason?: VoiceRebuildReason;
  /** Claude always forks; `fresh` is for runtimes that cannot (later phases). */
  seedMethod: "fork" | "fresh";
  /** The asker's key; null for a throwaway fork (no asker id: nothing is kept). */
  askerKey: string | null;
  /** What the turn resumes: the agent's session (a fork) or the voice session. */
  resumeSessionId: string;
  /** For a kept fork, the id the new voice session is given (`--session-id`); null when reused or thrown away. */
  forkSessionId: string | null;
  voiceSessionId: string | null;
  catchup: VoiceCatchup | null;
  sourceSessionId: string;
  sourceLastEntry: string | null;
  createdAt: number;
  /** The voice session a rebuild replaces: removed once the new one has answered. */
  replaces: string | null;
  /** The agent's kept voice sessions when the question came. */
  askerSessionCount: number;
}

export function voiceSessionStateFile(agentsDir: string, agentId: string): string {
  return agentStateFile(agentsDir, agentId, VOICE_SESSION_STATE_FILE);
}

/** The key an asker's voice session is kept under: a hash of their user id; null without one. */
export function voiceAskerKey(userId: string | null | undefined): string | null {
  if (typeof userId !== "string" || !userId.trim()) return null;
  return createHash("sha256").update(`raft-voice-asker:${userId}`).digest("hex").slice(0, 32);
}

function parseRecord(value: unknown): VoiceSessionRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const parsed = value as Record<string, unknown>;
  const str = (key: string) => (typeof parsed[key] === "string" && parsed[key] ? parsed[key] as string : null);
  const num = (key: string) => (typeof parsed[key] === "number" && Number.isFinite(parsed[key]) ? parsed[key] as number : 0);
  const runtime = str("runtime");
  const workspaceDir = str("workspaceDir");
  const voiceSessionId = str("voiceSessionId");
  const sourceSessionId = str("sourceSessionId");
  if (!runtime || !workspaceDir || !voiceSessionId || !sourceSessionId) return null;
  return {
    runtime,
    workspaceDir,
    voiceSessionId,
    sourceSessionId,
    lastSeenEntry: str("lastSeenEntry"),
    createdAt: num("createdAt"),
    lastUsedAt: num("lastUsedAt"),
    ...(parsed.lost === true ? { lost: true as const } : {}),
  };
}

export function readVoiceSessionStore(file: string): VoiceSessionStore {
  const store: VoiceSessionStore = { sessions: {}, evicted: {} };
  const raw = readPlainSmallFile(file, STORE_MAX_BYTES);
  if (!raw) return store;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.v !== 2) return store;
    const sessions = parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions as Record<string, unknown> : {};
    for (const [key, value] of Object.entries(sessions)) {
      const record = parseRecord(value);
      if (record && /^[0-9a-f]{32}$/.test(key)) store.sessions[key] = record;
    }
    const evicted = parsed.evicted && typeof parsed.evicted === "object" ? parsed.evicted as Record<string, unknown> : {};
    for (const [key, at] of Object.entries(evicted)) {
      if (/^[0-9a-f]{32}$/.test(key) && typeof at === "number" && Number.isFinite(at)) store.evicted[key] = at;
    }
  } catch {
    // Unreadable: treated as empty; the next answer writes a fresh one.
  }
  return store;
}

function writeVoiceSessionStore(file: string, store: VoiceSessionStore): void {
  try {
    writeAgentStateText(file, `${JSON.stringify({ v: 2, sessions: store.sessions, evicted: store.evicted })}\n`);
  } catch {
    // Not kept: the asker's next question forks again.
  }
}

/**
 * Remove a voice session's transcript (and Claude's per-session directory
 * beside it). Only a file named for that id that the runtime's own lookup
 * finds, and never the agent's own session.
 */
export function removeClaudeVoiceTranscript(voiceSessionId: string, notSessionId: string | null, homeDir?: string): void {
  if (!voiceSessionId || voiceSessionId === notSessionId || !/^[0-9a-f-]{8,64}$/i.test(voiceSessionId)) return;
  const ref = resolveRuntimeSessionRef("claude", voiceSessionId, homeDir);
  const file = ref.reachable ? ref.path : null;
  if (!file || path.basename(file) !== `${voiceSessionId}.jsonl`) return;
  try {
    rmSync(file, { force: true });
    const sidecar = path.join(path.dirname(file), voiceSessionId);
    if (statSync(sidecar, { throwIfNoEntry: false })?.isDirectory()) rmSync(sidecar, { recursive: true, force: true });
  } catch {
    // Best effort: a left-over transcript is only disk space.
  }
}

function removeRecordTranscript(record: VoiceSessionRecord, homeDir?: string): void {
  if (record.runtime === "claude") removeClaudeVoiceTranscript(record.voiceSessionId, record.sourceSessionId, homeDir);
}

/**
 * A record's transcript under each home a host keeps sessions in: the record
 * does not say which host made it, and each lookup only removes a file named
 * for that voice session. None given: the default home.
 */
function removeRecordTranscriptIn(record: VoiceSessionRecord, homeDirs: readonly string[]): void {
  const homes = homeDirs.length > 0 ? [...new Set(homeDirs)] : [undefined];
  for (const home of homes) removeRecordTranscript(record, home);
}

/**
 * The agent is gone from this computer (deleted, moved away): its voice
 * sessions go too, their transcripts looked up under the homes the hosts plan
 * and settle with (`runtimeSessionHomeDir`), not only the default one.
 */
export function forgetVoiceSessions(agentsDir: string, agentId: string, homeDirs: readonly string[] = []): void {
  try {
    const file = path.join(agentStateDir(agentsDir, agentId), VOICE_SESSION_STATE_FILE);
    for (const record of Object.values(readVoiceSessionStore(file).sessions)) removeRecordTranscriptIn(record, homeDirs);
    rmSync(file, { force: true });
  } catch {
    // Best effort: never in the way of the delete it follows.
  }
}

/**
 * A voice session no question has used for this long is dropped, with its
 * transcript (Tenny, #180): a caller who left the server or lost access does
 * not keep their questions on the Computer until five others call. Seven days
 * keeps a weekly caller's session warm.
 */
export const VOICE_SESSION_IDLE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
/** How often the daemon sweeps for idle voice sessions (also once at start). */
export const VOICE_SESSION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** How long after daemon start the first sweep runs. */
export const VOICE_SESSION_START_SWEEP_DELAY_MS = 60 * 1000;

export interface VoiceSessionSweepResult {
  /** Voice sessions dropped. */
  expired: number;
  /** Agents they belonged to. */
  agents: number;
}

/**
 * Drop every agent's voice sessions idle past `maxIdleMs` (their transcripts
 * under each of `homeDirs`), and eviction tombstones as old. An agent with a
 * side question running is skipped: the turn may be resuming one of them; the
 * next sweep takes it. A store left empty is removed. With `owns`, only the
 * agents it accepts are swept (#201: the agents dir is shared by every
 * server's runner on a Computer; another server's are its runner's to sweep).
 */
export function sweepIdleVoiceSessions(input: {
  agentsDir: string;
  homeDirs: readonly string[];
  nowMs: number;
  maxIdleMs?: number;
  busy?: (agentId: string) => boolean;
  /** The agents this sweep may touch; absent: every agent's (a runner of one server, as in tests). */
  owns?: (agentId: string) => boolean;
}): VoiceSessionSweepResult {
  const maxIdleMs = input.maxIdleMs ?? VOICE_SESSION_IDLE_EXPIRY_MS;
  const result: VoiceSessionSweepResult = { expired: 0, agents: 0 };
  let names: string[];
  try {
    names = readdirSync(path.join(input.agentsDir, AGENT_STATE_DIR_NAME), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return result;
  }
  for (const name of names) {
    let agentId: string;
    try {
      agentId = decodeURIComponent(name);
    } catch {
      continue;
    }
    try {
      if (input.owns && !input.owns(agentId)) continue;
      if (input.busy?.(agentId)) continue;
      const file = voiceSessionStateFile(input.agentsDir, agentId);
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      const store = readVoiceSessionStore(file);
      const expired: VoiceSessionRecord[] = [];
      for (const [key, record] of Object.entries(store.sessions)) {
        if (input.nowMs - record.lastUsedAt < maxIdleMs) continue;
        expired.push(record);
        delete store.sessions[key];
      }
      let tombstonesDropped = false;
      for (const [key, at] of Object.entries(store.evicted)) {
        if (input.nowMs - at < maxIdleMs) continue;
        delete store.evicted[key];
        tombstonesDropped = true;
      }
      if (expired.length === 0 && !tombstonesDropped) continue;
      if (Object.keys(store.sessions).length === 0 && Object.keys(store.evicted).length === 0) rmSync(file, { force: true });
      else writeVoiceSessionStore(file, store);
      for (const record of expired) removeRecordTranscriptIn(record, input.homeDirs);
      if (expired.length > 0) {
        result.expired += expired.length;
        result.agents += 1;
      }
    } catch {
      // Best effort: this agent's sessions are swept next time.
    }
  }
  return result;
}

/**
 * One quoted item: masked, on one line, clipped, without square brackets (the
 * prompt's own frames) and without the words of Raft's identity line, so text
 * the agent received cannot pass for the prompt's framing even mid-line.
 */
function clip(text: string, max: number): string {
  const flat = maskSecrets(text)
    .replace(/\s+/g, " ")
    .replace(/[[\]]/g, (bracket) => (bracket === "[" ? "(" : ")"))
    .replace(/raft\W{0,3}s\s*records/gi, "(quoted) records")
    .trim();
  return JSON.stringify(flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`);
}

function blockText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join(" ");
}

/** One line per thing the agent's session said or did; every line starts with "- ", so none reads as Raft's. */
function catchupLines(record: Record<string, unknown>): string[] {
  const message = record.message as Record<string, unknown> | undefined;
  const content = message?.content;
  const lines: string[] = [];
  if (record.type === "user") {
    if (typeof content === "string") {
      if (content.trim()) lines.push(`- Came in: ${clip(content, 600)}`);
      return lines;
    }
    if (!Array.isArray(content)) return lines;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) lines.push(`- Came in: ${clip(b.text, 600)}`);
      else if (b.type === "tool_result") {
        const text = blockText(b.content);
        lines.push(`- Tool result${b.is_error === true ? " (error)" : ""}: ${text.trim() ? clip(text, 300) : "(no text)"}`);
      }
    }
    return lines;
  }
  if (record.type === "assistant" && Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) lines.push(`- You said: ${clip(b.text, 800)}`);
      else if (b.type === "tool_use" && typeof b.name === "string") {
        let input = "";
        try {
          input = JSON.stringify(b.input ?? {});
        } catch {
          input = "";
        }
        lines.push(`- You called ${clip(b.name, 60)}: ${clip(input, 200)}`);
      }
    }
  }
  return lines;
}

/** The agent's main-chain transcript entries (with a `uuid`) in the tail, oldest first. */
export async function readClaudeSourceEntries(transcriptPath: string, tailBytes = CATCHUP_TAIL_BYTES): Promise<Array<Record<string, unknown> & { uuid: string }> | null> {
  const lines = await readTranscriptTailLines(transcriptPath, tailBytes);
  if (lines === null) return null;
  const entries: Array<Record<string, unknown> & { uuid: string }> = [];
  for (const line of lines) {
    if (!line) continue;
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (typeof record.uuid !== "string" || !record.uuid) continue;
      if (record.isSidechain === true) continue;
      entries.push(record as Record<string, unknown> & { uuid: string });
    } catch {
      // A torn line: skipped.
    }
  }
  return entries;
}

/**
 * What the agent's session did after `lastSeen`: null when that entry is not
 * in the tail (the transcript was rewritten, or it is too far back).
 */
export function claudeVoiceCatchup(entries: ReadonlyArray<Record<string, unknown> & { uuid: string }>, lastSeen: string | null): VoiceCatchup | null {
  if (!lastSeen) return entries.length === 0 ? { text: "", entries: 0, tokens: 0 } : null;
  const at = entries.findIndex((entry) => entry.uuid === lastSeen);
  if (at < 0) return null;
  const lines: string[] = [];
  let count = 0;
  for (const entry of entries.slice(at + 1)) {
    if (entry.isMeta === true || entry.isCompactSummary === true) continue;
    const entryLines = catchupLines(entry);
    if (entryLines.length === 0) continue;
    count += 1;
    lines.push(...entryLines);
  }
  const text = lines.join("\n");
  return { text, entries: count, tokens: Math.ceil(text.length / 4) };
}

/**
 * How this asker's question reaches their voice session: reuse it with a
 * catch-up, or fork a new one. Without an asker key, a throwaway fork.
 */
export async function planClaudeVoiceSession(input: {
  store: VoiceSessionStore;
  askerKey: string | null;
  runtime: string;
  workspaceDir: string;
  sourceSessionId: string;
  sourceTranscriptPath: string;
  homeDir?: string;
  nowMs: number;
  newSessionId?: () => string;
}): Promise<VoiceSessionPlan> {
  const { store, askerKey, sourceSessionId } = input;
  const askerSessionCount = Object.keys(store.sessions).length;
  if (!askerKey) {
    return {
      mode: "new",
      seedMethod: "fork",
      askerKey: null,
      resumeSessionId: sourceSessionId,
      forkSessionId: null,
      voiceSessionId: null,
      catchup: null,
      sourceSessionId,
      sourceLastEntry: null,
      createdAt: input.nowMs,
      replaces: null,
      askerSessionCount,
    };
  }
  const record = store.sessions[askerKey] ?? null;
  const entries = (await readClaudeSourceEntries(input.sourceTranscriptPath)) ?? [];
  const sourceLastEntry = entries.at(-1)?.uuid ?? null;
  const fork = (mode: VoiceSessionMode, rebuildReason?: VoiceRebuildReason): VoiceSessionPlan => {
    const id = (input.newSessionId ?? randomUUID)();
    return {
      mode,
      ...(rebuildReason ? { rebuildReason } : {}),
      seedMethod: "fork",
      askerKey,
      resumeSessionId: sourceSessionId,
      forkSessionId: id,
      voiceSessionId: id,
      catchup: null,
      sourceSessionId,
      sourceLastEntry,
      createdAt: input.nowMs,
      replaces: record && record.voiceSessionId !== sourceSessionId ? record.voiceSessionId : null,
      askerSessionCount,
    };
  };
  if (!record) return store.evicted[askerKey] !== undefined ? fork("rebuilt", "evicted") : fork("new");
  if (record.runtime !== input.runtime) return fork("rebuilt", "runtime_changed");
  if (record.workspaceDir !== input.workspaceDir) return fork("rebuilt", "moved");
  if (record.lost || record.voiceSessionId === sourceSessionId) return fork("rebuilt", "session_lost");
  if (!resolveRuntimeSessionRef("claude", record.voiceSessionId, input.homeDir).reachable) return fork("rebuilt", "session_lost");
  if (record.sourceSessionId !== sourceSessionId) return fork("rebuilt", "source_changed");
  const voiceFacts = await readRuntimeSessionResumeFacts("claude", record.voiceSessionId, input.homeDir);
  if ((voiceFacts.lastContextTokens ?? 0) > SIDE_ASK_FORK_MAX_CONTEXT_TOKENS) return fork("rebuilt", "too_long");
  const catchup = claudeVoiceCatchup(entries, record.lastSeenEntry);
  if (!catchup) return fork("rebuilt", "source_changed");
  if (catchup.text.length > VOICE_CATCHUP_MAX_CHARS) return fork("rebuilt", "too_long");
  return {
    mode: "reused",
    seedMethod: "fork",
    askerKey,
    resumeSessionId: record.voiceSessionId,
    forkSessionId: null,
    voiceSessionId: record.voiceSessionId,
    catchup: catchup.entries > 0 ? catchup : null,
    sourceSessionId,
    sourceLastEntry: sourceLastEntry ?? record.lastSeenEntry,
    createdAt: record.createdAt,
    replaces: null,
    askerSessionCount,
  };
}

/**
 * After the turn (and, for a timed-out one, after its process has exited): an
 * answer keeps the asker's voice session (dropping the one a rebuild replaced,
 * and evicting the least recently used past the cap); a fork that did not
 * answer is removed; a reused session whose resume failed is forked again
 * next time. A busy refusal or a throwaway fork changes nothing.
 */
export function settleClaudeVoiceSession(input: {
  file: string;
  plan: VoiceSessionPlan;
  outcome: string;
  /** The session id the CLI reported, when it answered. */
  sessionId?: string;
  runtime: string;
  workspaceDir: string;
  homeDir?: string;
  nowMs: number;
}): void {
  const { plan, outcome } = input;
  const askerKey = plan.askerKey;
  if (outcome === "busy" || !askerKey || !plan.voiceSessionId) return;
  if (outcome === "answered") {
    const voiceSessionId = input.sessionId && input.sessionId !== plan.sourceSessionId ? input.sessionId : plan.voiceSessionId;
    // Read again: the plan's copy may be older than another asker's answer.
    const store = readVoiceSessionStore(input.file);
    const previous = store.sessions[askerKey];
    store.sessions[askerKey] = {
      runtime: input.runtime,
      workspaceDir: input.workspaceDir,
      voiceSessionId,
      sourceSessionId: plan.sourceSessionId,
      lastSeenEntry: plan.sourceLastEntry,
      createdAt: plan.createdAt,
      lastUsedAt: input.nowMs,
    };
    delete store.evicted[askerKey];
    const stale = new Set<string>();
    if (plan.replaces && plan.replaces !== voiceSessionId) stale.add(plan.replaces);
    if (previous && previous.voiceSessionId !== voiceSessionId) stale.add(previous.voiceSessionId);
    const evicted: VoiceSessionRecord[] = [];
    const keys = Object.keys(store.sessions).filter((key) => key !== askerKey)
      .sort((a, b) => store.sessions[a]!.lastUsedAt - store.sessions[b]!.lastUsedAt);
    while (keys.length + 1 > VOICE_SESSIONS_MAX_PER_AGENT) {
      const key = keys.shift()!;
      evicted.push(store.sessions[key]!);
      delete store.sessions[key];
      store.evicted[key] = input.nowMs;
    }
    const tombstones = Object.entries(store.evicted).sort((a, b) => b[1] - a[1]).slice(0, VOICE_EVICTED_MAX);
    store.evicted = Object.fromEntries(tombstones);
    writeVoiceSessionStore(input.file, store);
    for (const id of stale) removeClaudeVoiceTranscript(id, plan.sourceSessionId, input.homeDir);
    for (const record of evicted) removeRecordTranscript(record, input.homeDir);
    return;
  }
  if (plan.forkSessionId) {
    removeClaudeVoiceTranscript(plan.forkSessionId, plan.sourceSessionId, input.homeDir);
    return;
  }
  if (outcome === "failed") {
    const store = readVoiceSessionStore(input.file);
    const record = store.sessions[askerKey];
    if (record && record.voiceSessionId === plan.voiceSessionId) {
      store.sessions[askerKey] = { ...record, lost: true };
      writeVoiceSessionStore(input.file, store);
    }
  }
}

/** The `daemon.agent.side_ask` fields for a question's voice session. */
export function voiceSessionTraceAttrs(plan: VoiceSessionPlan | null): Record<string, string | number | boolean> {
  if (!plan) return {};
  return {
    session_mode: plan.mode,
    ...(plan.rebuildReason ? { rebuild_reason: plan.rebuildReason } : {}),
    seed_method: plan.seedMethod,
    catchup_entries: plan.catchup?.entries ?? 0,
    catchup_tokens: plan.catchup?.tokens ?? 0,
    asker_session_count: plan.askerSessionCount,
    ...(plan.askerKey ? {} : { ephemeral: true }),
  };
}
