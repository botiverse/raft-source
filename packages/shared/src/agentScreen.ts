// An agent's screen on its agent page (docs/contracts/agent-screen.md): the
// windows a Bottega agent saw when it took its latest step, each with the block
// under its title bar as the model read it. The daemon reads each
// `bottega/screen` frame from OAR's record stream, keeps it within
// AGENT_SCREEN_MAX_BYTES (`fitAgentScreen`) and sends only the latest of a
// burst (`agent:screen`); the server keeps one Redis key per agent (no history)
// and the Activity tab's Screen view draws it, one card per window. Behind the
// server flag `agent_runtime_oar_bottega`. It is the agent's own screen: whoever
// may see the agent's activity sees it as the agent did.

import { z } from "zod";

import { lazySchema } from "./lazySchema";

/**
 * The server reads `agent:screen` with its windows (and keeps it while the
 * flag is on). A daemon sends the frame only on a connection whose
 * `machine:context` advertises this, so a server that reads another shape
 * never receives it. (v1 carried the screen flattened to text.)
 */
export const SERVER_CAPABILITY_AGENT_SCREEN_V2 = "agent:screen-v2";

/** One screen as JSON, in UTF-8 bytes. A bigger one has lines cut from the middle of its heaviest windows (`fitAgentScreen`). */
export const AGENT_SCREEN_MAX_BYTES = 256 * 1024;
/** Windows on one screen; past this the rest are left out. */
export const AGENT_SCREEN_MAX_WINDOWS = 64;
/** A window's id or app name. */
export const AGENT_SCREEN_MAX_NAME_CHARS = 64;
/** A window's title, or what its app says it holds. */
export const AGENT_SCREEN_MAX_LABEL_CHARS = 512;
/** One line of a window; a longer one is cut and ends in `…`. */
export const AGENT_SCREEN_MAX_LINE_CHARS = 4_000;
/** A burst of screens is sent once it has been quiet this long: only the latest. */
export const AGENT_SCREEN_QUIET_MS = 2_000;
/** A screen that never goes quiet is sent at most this long after the first unsent screen of its burst (still at most one per AGENT_SCREEN_MIN_INTERVAL_MS). */
export const AGENT_SCREEN_MAX_WAIT_MS = 10_000;
/** At most one screen per agent this often. */
export const AGENT_SCREEN_MIN_INTERVAL_MS = 10_000;
/** A stored screen's TTL, reset on every write: one not updated for this long is gone. */
export const AGENT_SCREEN_RETENTION_MS = 24 * 60 * 60 * 1_000;

const encoder = new TextEncoder();

const agentIdSchema = lazySchema("agentScreenAgentIdSchema", () => z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/));

/** One screen as the daemon sends it. Strict: a payload with anything else is dropped whole. */
export const agentScreenWireSchema = lazySchema("agentScreenWireSchema", () => {
  const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
  const window = z.strictObject({
    /** The runtime's window id (`w5`). */
    id: z.string().min(1).max(AGENT_SCREEN_MAX_NAME_CHARS),
    /** The app the window belongs to (`raft`, `editor`, `notes`). */
    app: z.string().min(1).max(AGENT_SCREEN_MAX_NAME_CHARS),
    title: z.string().max(AGENT_SCREEN_MAX_LABEL_CHARS),
    /** What the app holds, in its own words (`3 open`, `ln 1-11/11`); "" when it says nothing. */
    holding: z.string().max(AGENT_SCREEN_MAX_LABEL_CHARS),
    /** In the prompt at this step; a window off the screen has no lines. */
    onScreen: z.boolean(),
    focused: z.boolean(),
    /** Stood down to one line at this step. */
    collapsed: z.boolean().optional(),
    /** The step at which the window's block last changed. */
    changedAt: count,
    /** What the window cost in the prompt, in tokens. */
    tokens: count,
    /** The block under the title bar, as the model read it (less `cut`). */
    lines: z.array(z.string().max(AGENT_SCREEN_MAX_LINE_CHARS + 1)),
    /** Lines left out to keep the screen within AGENT_SCREEN_MAX_BYTES: `lines` (count) were taken out before `lines[at]`. */
    cut: z.strictObject({ at: count, lines: count.min(1) }).optional(),
  });
  return z.strictObject({
    /** The step taken from this screen. */
    step: count,
    /** The tokens the windows share. */
    budget: count,
    /** The whole prompt of that step, in tokens. */
    promptTokens: count,
    /** In the order the model reads them. */
    windows: z.array(window).max(AGENT_SCREEN_MAX_WINDOWS),
    /** Windows the runtime drew past AGENT_SCREEN_MAX_WINDOWS, left out of `windows`; absent when none were. */
    windowsLeftOut: count.min(1).optional(),
    /** When the runtime said it (OAR's receive time of the frame). */
    capturedAt: z.string().datetime({ offset: true }),
  }).refine((screen) => encoder.encode(JSON.stringify(screen)).byteLength <= AGENT_SCREEN_MAX_BYTES, { message: "screen over the byte cap" });
});

export type AgentScreenWire = z.infer<typeof agentScreenWireSchema>;
export type AgentScreenWindow = AgentScreenWire["windows"][number];

/** A screen's size as JSON, in UTF-8 bytes (what the cap counts). */
export function agentScreenByteLength(screen: AgentScreenWire): number {
  return encoder.encode(JSON.stringify(screen)).byteLength;
}

/** A line's share of its screen's JSON: the string and the comma after it. */
const lineBytes = (line: string): number => encoder.encode(JSON.stringify(line)).byteLength + 1;

/**
 * `screen` within `maxBytes`: while it is bigger, lines are taken out of the
 * middle of the window whose lines weigh most, so its first and last lines
 * stay, and the window's `cut` says how many and where. Nothing else changes.
 */
export function fitAgentScreen(screen: AgentScreenWire, maxBytes: number = AGENT_SCREEN_MAX_BYTES): AgentScreenWire {
  let over = agentScreenByteLength(screen) - maxBytes;
  if (over <= 0) return screen;
  const windows = screen.windows.map((win) => ({ ...win, lines: [...win.lines] }));
  while (over > 0) {
    let heaviest: AgentScreenWindow | undefined;
    let weight = 0;
    for (const win of windows) {
      const bytes = win.lines.reduce((sum, line) => sum + lineBytes(line), 0);
      if (bytes > weight) [heaviest, weight] = [win, bytes];
    }
    if (!heaviest) break;
    let at = heaviest.cut?.at ?? Math.ceil(heaviest.lines.length / 2);
    let cut = heaviest.cut?.lines ?? 0;
    // The cut grows from where it is, a line after it and then a line before it, until enough is gone.
    for (let after = true, saved = 0; saved < over && heaviest.lines.length > 0; after = !after) {
      const index = after && at < heaviest.lines.length ? at : at > 0 ? at - 1 : at;
      saved += lineBytes(heaviest.lines[index]!);
      heaviest.lines.splice(index, 1);
      if (index < at) at -= 1;
      cut += 1;
    }
    heaviest.cut = { at, lines: cut };
    over = agentScreenByteLength({ ...screen, windows }) - maxBytes;
  }
  return { ...screen, windows };
}

/** `agent:screen`, daemon to server. */
export interface AgentScreenMachineMessage {
  type: "agent:screen";
  agentId: string;
  launchId?: string;
  /** The OAR session the screen was drawn in (the id the daemon reports as `agent:session`). A frame without one is not kept. */
  sessionId: string;
  screen: AgentScreenWire;
}

/** Parses the frame's fields the server reads (the agent, its session and the screen); a missing or empty session, or anything else in the screen, drops it. */
export function safeParseAgentScreenMessage(value: unknown): { success: true; agentId: string; sessionId: string; screen: AgentScreenWire } | { success: false } {
  if (!value || typeof value !== "object") return { success: false };
  const raw = value as { agentId?: unknown; sessionId?: unknown; screen?: unknown };
  const agentId = agentIdSchema.safeParse(raw.agentId);
  const screen = agentScreenWireSchema.safeParse(raw.screen);
  if (!agentId.success || !screen.success) return { success: false };
  if (typeof raw.sessionId !== "string" || raw.sessionId.length === 0) return { success: false };
  return { success: true, agentId: agentId.data, sessionId: raw.sessionId, screen: screen.data };
}

/**
 * `GET /api/agents/:id/screen`: the agent's last screen, or `none` (nothing
 * kept: never sent, cleared by a session reset or a move to another Computer,
 * or older than AGENT_SCREEN_RETENTION_MS).
 */
export type AgentScreenReadResponse =
  | { status: "none" }
  | {
      status: "known";
      screen: AgentScreenWire;
      /** When the server received it. */
      receivedAt: string;
    };

/**
 * Reads a `GET /api/agents/:id/screen` reply. A page and a server one release
 * apart (a deploy under way, a rollback) can disagree on its shape; a reply in
 * any other shape is not a screen, and the caller treats it as a failed read.
 */
export function safeParseAgentScreenReadResponse(value: unknown): AgentScreenReadResponse | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { status?: unknown; screen?: unknown; receivedAt?: unknown };
  if (raw.status === "none") return { status: "none" };
  if (raw.status !== "known" || typeof raw.receivedAt !== "string") return null;
  const screen = agentScreenWireSchema.safeParse(raw.screen);
  return screen.success ? { status: "known", screen: screen.data, receivedAt: raw.receivedAt } : null;
}
