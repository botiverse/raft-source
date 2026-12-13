import { handleConfusableKeys, NAME_MAX_LENGTH, validateAgentNameReason } from "@botiverse/raft-shared";

import { refusalSentenceOf } from "../../utils/apiErrorResponse";
import { isElectronDesktopShell } from "../../utils/desktopShell";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { correlateSelfMachine } from "../machine/localComputer/localComputerLogic";
import type { LocalMachineIdentity } from "../machine/localComputer/localComputerLogic";

// Desktop-only Handoff (#kabi-desktop task #13 → task #104): recent LOCAL
// Claude Code / Codex sessions read through the electron bridge, migrated into a
// normal Raft agent (existing createAgent API + a previewed briefing DM). This
// module holds the bridge access and the pure helpers; the UI lives in
// HandoffCreateFlow (rendered inside Create Agent as the "start from a local
// session" option since task #104 — the standalone rail page is gone).

export interface LocalSession {
  tool: "claude-code" | "codex";
  sessionId: string;
  cwd: string | null;
  model: string | null;
  title: string | null;
  lastActiveAt: number;
  sizeBytes: number;
  transcriptPath: string;
  activeRecently: boolean;
}

export interface SessionExcerpt {
  firstUserMessage: string | null;
  recentExcerpt: string;
}

export interface ContentSearchResult {
  // Full summaries (not ids): a hit may live outside the recency-bounded initial
  // listing, so the flow renders these directly rather than filtering the list.
  matches: LocalSession[];
  complete: boolean;
}

export interface HandoffBridge {
  listSessions(): Promise<LocalSession[]>;
  sessionExcerpt(input: { transcriptPath: string; tool: string }): Promise<SessionExcerpt>;
  /**
   * Full-content search over transcript bodies (id + directory + model + title +
   * body, all query terms must match somewhere). Optional: an older desktop
   * bridge without it degrades to metadata-only search.
   */
  searchContent?(query: string): Promise<ContentSearchResult>;
}

export function getHandoffBridge(): HandoffBridge | null {
  // Runtime narrowing, not just a type assertion: the preload owns this shape,
  // but a stale/foreign global must not crash the flow.
  const handoff: unknown = getDesktopBridge()?.handoff;
  if (!handoff || typeof handoff !== "object") return null;
  const candidate = handoff as Partial<HandoffBridge>;
  if (typeof candidate.listSessions !== "function" || typeof candidate.sessionExcerpt !== "function") return null;
  return candidate as HandoffBridge;
}

/**
 * Whether Create Agent may offer "start from a local session": the desktop
 * shell AND a bridge that can scan sessions. Web is always false.
 */
export function isHandoffAvailable(): boolean {
  return isElectronDesktopShell() && getHandoffBridge() !== null;
}

export type SearchState =
  | { status: "idle" }
  | { status: "pending"; query: string }
  | { status: "done"; query: string; summaries: LocalSession[]; complete: boolean };

export type SearchAction =
  | { type: "reset" }
  | { type: "pending"; query: string }
  | { type: "done"; query: string; summaries: LocalSession[]; complete: boolean };

export function searchReducer(_state: SearchState, action: SearchAction): SearchState {
  switch (action.type) {
    case "reset": return { status: "idle" };
    case "pending": return { status: "pending", query: action.query };
    case "done": return { status: "done", query: action.query, summaries: action.summaries, complete: action.complete };
  }
}

export type LocalIdentity = LocalMachineIdentity;

export interface MachineLike {
  id: string;
  hostname: string | null;
  status: "online" | "offline";
  computerAttachedByCurrentUser?: boolean;
}

/**
 * The machineStore row this app runs on, ONLINE only: the same match as the
 * Computers list's "This device" (correlateSelfMachine — the attachment's
 * machineId; a hostname only while no attachment names an id, for a row the
 * current user attached, matching exactly one such row — so a handoff never
 * routes to another computer).
 */
export function pickLocalOnlineMachine<T extends MachineLike>(
  machines: readonly T[],
  identity: LocalIdentity,
): T | null {
  const match = correlateSelfMachine(machines, identity);
  return match?.status === "online" ? match : null;
}

export const TOOL_LABEL: Record<LocalSession["tool"], string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
};

export function dirBasename(cwd: string | null): string | null {
  if (!cwd) return null;
  const parts = cwd.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? null;
}

/** Prefix for a folder name that does not start with a letter (`2024-site` → `agent-2024-site`). */
const AGENT_NAME_PREFIX = "agent-";

/**
 * A valid agent name (validateAgentNameReason) made from a session folder's
 * name, or null when nothing usable remains. The folder name is only the
 * DEFAULT the user may edit; the server refuses a name that does not start
 * with a letter, has characters other than letters, digits, `-` and `_`, or
 * is longer than NAME_MAX_LENGTH, so `my.app` would otherwise be a bare 400.
 *
 * Every run of other characters becomes one `-` (`my.app` → `my-app`,
 * `my project` → `my-project`), `-`/`_` are trimmed from both ends, a name
 * not starting with a letter gets the `agent-` prefix, and the result is cut
 * to the maximum length (by code point, never splitting a character).
 * Anything the server would still refuse (a reserved handle, mixed scripts)
 * returns null so the caller falls back to its own default.
 */
export function agentNameFromFolder(folder: string | null): string | null {
  if (!folder) return null;
  let name = trimNameEnds(folder.normalize("NFC").replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/-{2,}/g, "-"));
  if (!name) return null;
  if (!/^\p{L}/u.test(name)) name = `${AGENT_NAME_PREFIX}${name}`;
  name = trimNameEnds(cutToLength(name, NAME_MAX_LENGTH));
  return validateAgentNameReason(name) === null ? name : null;
}

function trimNameEnds(value: string): string {
  return value.replace(/^[-_]+|[-_]+$/g, "");
}

/** `value` cut to at most `max` UTF-16 units (the server's length), never splitting a character. */
function cutToLength(value: string, max: number): string {
  let cut = "";
  for (const char of value) {
    if (cut.length + char.length > max) break;
    cut += char;
  }
  return cut;
}

/** How many numbered variants (`-2` … ) to try before giving up on a name. */
const MAX_NAME_SUFFIX = 99;

/**
 * `name`, or the first of `name-2`, `name-3`, … not already `taken` (agents
 * and members), so a second take-over from the same folder does not default
 * to a name the server refuses only after the click. Compared the way the
 * server compares handles: by confusable key (handleConfusableKeys, either
 * key equal), which is case-insensitive and also catches look-alikes. The
 * base is shortened so the suffixed name stays within NAME_MAX_LENGTH. Null
 * when no variant is free and valid: the caller uses suggestAgentName, as
 * Create Agent does.
 */
export function freeAgentName(name: string, taken: Iterable<string>): string | null {
  const takenA = new Set<string>();
  const takenB = new Set<string>();
  for (const handle of taken) {
    const keys = handleConfusableKeys(handle);
    takenA.add(keys.a);
    takenB.add(keys.b);
  }
  const isFree = (candidate: string) => {
    const keys = handleConfusableKeys(candidate);
    return !takenA.has(keys.a) && !takenB.has(keys.b);
  };
  if (isFree(name)) return name;
  for (let n = 2; n <= MAX_NAME_SUFFIX; n += 1) {
    const suffix = `-${n}`;
    const base = trimNameEnds(cutToLength(name, NAME_MAX_LENGTH - suffix.length));
    if (!base) return null;
    const candidate = `${base}${suffix}`;
    if (validateAgentNameReason(candidate) === null && isFree(candidate)) return candidate;
  }
  return null;
}

/**
 * A localized failure line followed by the server's own sentence when it sent
 * one (refusalSentenceOf), e.g. why the briefing DM was refused. Without one
 * (a network error, a 5xx), the localized line alone: never axios's
 * "Request failed with status code 400".
 */
export function withServerSentence(message: string, error: unknown): string {
  const sentence = refusalSentenceOf(error);
  return sentence ? `${message} ${sentence}` : message;
}
