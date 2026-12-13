// The agent page's Screen view in Activity, daemon side (docs/contracts/agent-screen.md).
//
// Bottega says `screen` at each step (the windows the agent saw, as the model
// read them); OAR records it as a `bottega/screen` frame. This reads those
// frames from the session's record stream (`Session.rawEvents`) only: never
// from bottega's own output or files. OAR applies its session credential
// handling (SessionOptions.env values) to every record before it reaches an
// observer; nothing else is done to the text here, so what a window shows of
// a file is sent as the agent saw it.
//
// A burst of screens is sent once it has been quiet AGENT_SCREEN_QUIET_MS, or
// AGENT_SCREEN_MAX_WAIT_MS after its first unsent screen if it never goes quiet,
// only the latest, and at most once every AGENT_SCREEN_MIN_INTERVAL_MS per
// agent. A screen over AGENT_SCREEN_MAX_BYTES loses lines from the middle of
// its heaviest windows (`fitAgentScreen`).

import type { RawEvent } from "@botiverse/oar";
import {
  AGENT_SCREEN_MAX_BYTES,
  AGENT_SCREEN_MAX_LABEL_CHARS,
  AGENT_SCREEN_MAX_LINE_CHARS,
  AGENT_SCREEN_MAX_NAME_CHARS,
  AGENT_SCREEN_MAX_WAIT_MS,
  AGENT_SCREEN_MAX_WINDOWS,
  AGENT_SCREEN_MIN_INTERVAL_MS,
  AGENT_SCREEN_QUIET_MS,
  agentScreenByteLength,
  fitAgentScreen,
  type AgentScreenWindow,
  type AgentScreenWire,
} from "@botiverse/raft-shared";

export const BOTTEGA_SCREEN_FRAME_TYPE = "bottega/screen";

type Cancel = () => void;

export interface BottegaScreenRelayOptions {
  /** Sends one screen; false when it was not sent (the server or the flag says no), so the interval does not start. */
  send(screen: AgentScreenWire): boolean;
  now(): number;
  /** A one-shot timer; the default is an unref'd setTimeout. */
  schedule?(run: () => void, ms: number): Cancel;
  maxBytes?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);
/** A string within `max` UTF-16 units, as the wire counts (a longer one is cut, never inside a surrogate pair, and ends in `…`); "" for anything else. */
const clip = (value: unknown, max: number): string => {
  if (typeof value !== "string") return "";
  if (value.length <= max) return value;
  const end = /[\uD800-\uDBFF]/.test(value[max - 2] ?? "") ? max - 2 : max - 1;
  return `${value.slice(0, end)}…`;
};

/**
 * A `bottega/screen` frame's `native` (bottega serve.ts `screenOf`) as the
 * wire's screen, less its time: each field the wire knows, cut to the wire's
 * limits; a window without an id or app, or past AGENT_SCREEN_MAX_WINDOWS, is
 * left out (those past the cap are counted in `windowsLeftOut`). Null when it
 * is not a screen.
 */
export function readBottegaScreen(native: unknown): Omit<AgentScreenWire, "capturedAt"> | null {
  if (!isRecord(native) || native.type !== "screen" || !Array.isArray(native.windows)) return null;
  const windows: AgentScreenWindow[] = [];
  let leftOut = 0;
  for (const win of native.windows) {
    if (!isRecord(win)) continue;
    const id = clip(win.id, AGENT_SCREEN_MAX_NAME_CHARS);
    const app = clip(win.app, AGENT_SCREEN_MAX_NAME_CHARS);
    if (id.length === 0 || app.length === 0) continue;
    if (windows.length >= AGENT_SCREEN_MAX_WINDOWS) {
      leftOut += 1;
      continue;
    }
    windows.push({
      id,
      app,
      title: clip(win.title, AGENT_SCREEN_MAX_LABEL_CHARS),
      holding: clip(win.holding, AGENT_SCREEN_MAX_LABEL_CHARS),
      onScreen: win.onScreen !== false,
      focused: win.focused === true,
      ...(win.collapsed === true ? { collapsed: true } : {}),
      changedAt: count(win.changedAt),
      tokens: count(win.tokens),
      lines: Array.isArray(win.lines) ? win.lines.map((line) => clip(line, AGENT_SCREEN_MAX_LINE_CHARS + 1)) : [],
    });
  }
  return { step: count(native.step), budget: count(native.budget), promptTokens: count(native.promptTokens), windows, ...(leftOut > 0 ? { windowsLeftOut: leftOut } : {}) };
}

/** One agent's screens of one session: keeps the latest, sends it once the burst is quiet (or has waited long enough) and the interval allows. */
export class BottegaScreenRelay {
  private pending: { native: unknown; receivedAt: number } | null = null;
  private quiet: Cancel | null = null;
  private maxWait: Cancel | null = null;
  private interval: Cancel | null = null;
  /** The burst went quiet since its latest screen. */
  private quietReached = false;
  /** The burst's first unsent screen has waited AGENT_SCREEN_MAX_WAIT_MS: sticky until the send. */
  private maxWaitReached = false;
  private lastSentAt: number | null = null;
  private disposed = false;
  private readonly schedule: (run: () => void, ms: number) => Cancel;

  constructor(private readonly options: BottegaScreenRelayOptions) {
    this.schedule = options.schedule ?? ((run, ms) => {
      const timer = setTimeout(run, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  }

  /** A record of `sessionId`'s stream: only its root's `bottega/screen` frames count. */
  observe(record: RawEvent, sessionId: string): void {
    if (this.disposed || record.kind !== "frame" || record.sessionId !== sessionId || record.agentPath.length !== 0) return;
    if (record.body.type !== BOTTEGA_SCREEN_FRAME_TYPE) return;
    this.pending = { native: record.body.native, receivedAt: record.receivedAt };
    this.quietReached = false;
    this.quiet?.();
    this.quiet = this.schedule(() => {
      this.quiet = null;
      this.quietReached = true;
      this.flush();
    }, AGENT_SCREEN_QUIET_MS);
    // From the burst's first unsent screen; not restarted by later ones.
    this.maxWait ??= this.schedule(() => {
      this.maxWait = null;
      this.maxWaitReached = true;
      this.flush();
    }, AGENT_SCREEN_MAX_WAIT_MS);
  }

  dispose(): void {
    this.disposed = true;
    this.pending = null;
    for (const cancel of [this.quiet, this.maxWait, this.interval]) cancel?.();
    this.quiet = null;
    this.maxWait = null;
    this.interval = null;
  }

  private flush(): void {
    if (this.disposed || this.pending === null || !(this.quietReached || this.maxWaitReached)) return;
    const now = this.options.now();
    const wait = this.lastSentAt === null ? 0 : this.lastSentAt + AGENT_SCREEN_MIN_INTERVAL_MS - now;
    if (wait > 0) {
      this.interval ??= this.schedule(() => {
        this.interval = null;
        this.flush();
      }, wait);
      return;
    }
    const { native, receivedAt } = this.pending;
    // The burst is spent: the next screen starts a new one.
    this.pending = null;
    this.quiet?.();
    this.maxWait?.();
    this.quiet = null;
    this.maxWait = null;
    this.quietReached = false;
    this.maxWaitReached = false;
    const screen = readBottegaScreen(native);
    if (screen === null) return;
    const capturedAt = new Date(Number.isFinite(receivedAt) ? receivedAt : now).toISOString();
    const maxBytes = this.options.maxBytes ?? AGENT_SCREEN_MAX_BYTES;
    const fitted = fitAgentScreen({ ...screen, capturedAt }, maxBytes);
    // Still over with every line gone (the windows' names and titles alone): the server would drop it, so it is not sent.
    if (agentScreenByteLength(fitted) > maxBytes) return;
    const sent = this.options.send(fitted);
    if (sent) this.lastSentAt = now;
  }
}
