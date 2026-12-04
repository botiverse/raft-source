/**
 * slock.web.jank — real-user slow-frame attribution via W3C Long Animation
 * Frames (`PerformanceObserver({ type: "long-animation-frame", buffered: true })`).
 *
 * Complements `slock.web.vitals` (which counts aggregate INP and `longtask`
 * totals per tab) by attributing genuinely slow animation frames (>= 200 ms)
 * to their dominant script invoker, sanitized bundle file, function identifier,
 * and closed-set UI interaction surface (`composer_mention`, `composer_channel`,
 * `composer`, `thread_panel`, `timeline`, `sidebar`, `modal`, `artifact`, `other`).
 *
 * Privacy & volume discipline:
 *   - Unsupported browsers cleanly no-op.
 *   - Token-bucket rate limit (`JANK_MAX_BURST = 3`, `JANK_MAX_PER_MINUTE = 6`)
 *     plus hard per-session ceiling (`JANK_SESSION_CAP = 50`, after which the
 *     observer disconnects) prevent a degraded tab from flooding telemetry.
 *   - Zero PII: origins, query strings, hash fragments, and non-asset URL paths
 *     are stripped; Vite 8-char bundle hashes normalize to `[hash]`
 *     (`index-Ab12Cd34.js` -> `index-[hash].js`); DOM IDs, classes, selectors,
 *     channel names, handles, message IDs, and user text never cross this module.
 *
 * Custom-protocol caveat (`app://raft/` in Raft Desktop):
 *   - Per the W3C Long Animation Frames spec (`PerformanceScriptTiming`),
 *     Chromium only attributes `http:` and `https:` scripts in `entry.scripts`
 *     (Electron #47630). On `app://raft/`, `script_count` is always `0`
 *     (`invoker_type = "none"`, `source_file = "none"`) even when JS executed
 *     for seconds during the frame; attribute desktop jank via `active_surface`,
 *     `duration_ms - render_duration_ms` (pre-render JS + forced sync layout),
 *     and `style_and_layout_duration_ms` (`styleAndLayoutStart..frameEnd`,
 *     which spans final style/layout through paint/commit), plus the coarse
 *     UI context below.
 *
 * UI context (#_lounge-innout-8095:#1): `route_kind` (closed page kind from the
 * path, never the path), `pointer_moving` (the pointer was moving around the
 * frame: a hover-driven freeze) and `hover_surface` (the closed region the
 * pointer last entered). Pointer tracking is two passive document listeners
 * that store a timestamp and a WeakRef; nothing is read from the element until
 * a slow frame is emitted, and then only its structural attributes.
 */

import { machineTraceAttrs } from "./machineInfo";
import { clientPlatformHint } from "../utils/clientPlatformHint";
import { viewSwitchForPath } from "./viewSwitchSpan";
import { authBootBrowserBucketFromUserAgent, emitWebEvent } from "../utils/webAuthTrace";

type WebJankTraceEventName = "slock.web.jank";
const WEB_JANK_EVENT: WebJankTraceEventName = "slock.web.jank";

export const JANK_DURATION_THRESHOLD_MS = 200;
export const JANK_MAX_BURST = 3;
export const JANK_MAX_PER_MINUTE = 6;
export const JANK_SESSION_CAP = 50;

const TOKEN_REFILL_MS = 60_000 / JANK_MAX_PER_MINUTE; // 10,000 ms per token

export const WEB_JANK_INVOKER_TYPES = [
  "user-callback",
  "event-listener",
  "resolve-promise",
  "reject-promise",
  "classic-script",
  "module-script",
  "other",
  "none",
] as const;

export type WebJankInvokerType = (typeof WEB_JANK_INVOKER_TYPES)[number];

export const WEB_JANK_ACTIVE_SURFACES = [
  "composer_mention",
  "composer_channel",
  "composer",
  "thread_panel",
  "timeline",
  "sidebar",
  "modal",
  "artifact",
  "tasks",
  "activity",
  "computers",
  "members",
  "saved",
  "other",
] as const;

export type WebJankActiveSurface = (typeof WEB_JANK_ACTIVE_SURFACES)[number];

export const WEB_JANK_ROUTE_KINDS = [
  "channel",
  "dm",
  "thread",
  "task",
  "message_jump",
  "tasks",
  "activity",
  "artifacts",
  "computers",
  "members",
  "saved",
  "other",
] as const;

export type WebJankRouteKind = (typeof WEB_JANK_ROUTE_KINDS)[number];

/** The pointer counts as moving through a frame when a move came within this long of it. */
export const JANK_POINTER_MOVING_WINDOW_MS = 500;
/** How many of the frame's longest scripts `top_scripts` lists. */
export const JANK_TOP_SCRIPTS = 3;

export interface WebJankAttrs extends Record<string, unknown> {
  duration_ms: number;
  blocking_duration_ms: number;
  render_duration_ms: number;
  style_and_layout_duration_ms: number;
  script_count: number;
  top_script_duration_ms: number;
  invoker_type: WebJankInvokerType;
  invoker: string;
  source_function_name: string;
  source_file: string;
  active_surface: WebJankActiveSurface;
  script_total_duration_ms: number;
  top_scripts: string;
  route_kind: WebJankRouteKind;
  pointer_moving: boolean;
  hover_surface: WebJankActiveSurface | "none";
  suppressed_count: number;
  visibility: "visible" | "hidden";
  browser_family: string;
  form_factor: "phone" | "computer";
  platform: string;
}

export interface LoAFScriptTimingLike {
  duration?: number;
  invokerType?: string;
  invoker?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
}

export interface LoAFEntryLike extends Partial<PerformanceEntry> {
  startTime?: number;
  duration?: number;
  blockingDuration?: number;
  renderStart?: number;
  styleAndLayoutStart?: number;
  scripts?: readonly LoAFScriptTimingLike[];
}

type WebJankEmitter = (name: WebJankTraceEventName, attrs: WebJankAttrs) => void;

const KNOWN_W3C_INVOKER_TYPES = new Set<string>([
  "user-callback",
  "event-listener",
  "resolve-promise",
  "reject-promise",
  "classic-script",
  "module-script",
]);

const SAFE_EVENT_TARGETS = new Map<string, string>([
  ["window", "Window"],
  ["document", "Document"],
  ["websocket", "WebSocket"],
  ["xmlhttprequest", "XMLHttpRequest"],
  ["messageport", "MessagePort"],
  ["abortsignal", "AbortSignal"],
  ["broadcastchannel", "BroadcastChannel"],
  ["mediaquerylist", "MediaQueryList"],
  ["serviceworkercontainer", "ServiceWorkerContainer"],
  ["filereader", "FileReader"],
  ["eventtarget", "EventTarget"],
]);

const SAFE_HTML_TAGS = new Set<string>([
  "A", "ARTICLE", "ASIDE", "AUDIO", "BODY", "BUTTON", "CANVAS", "CODE", "DETAILS",
  "DIALOG", "DIV", "FORM", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER",
  "HTML", "IFRAME", "IMG", "INPUT", "LABEL", "LI", "MAIN", "NAV", "OL", "OPTION",
  "P", "PRE", "SECTION", "SELECT", "SPAN", "SUMMARY", "SVG", "TABLE", "TD",
  "TEXTAREA", "TH", "TR", "UL", "VIDEO",
]);

// Matches Vite/Rolldown's default 8-char base64url content hash suffix (same as clientErrorTrace.ts).
const ASSET_HASH_RE = /-[A-Za-z0-9_-]{8}$/;
// Guard against dynamic IDs or UUID fragments ever appearing in identifiers or dev file names.
const HEX_RUN_RE = /[0-9a-f]{8}/i;
const DIGIT_RUN_RE = /\d{6}/;

export function sanitizeJankInvokerType(raw: unknown, hasScript: boolean): WebJankInvokerType {
  if (!hasScript) return "none";
  if (typeof raw === "string" && KNOWN_W3C_INVOKER_TYPES.has(raw)) {
    return raw as WebJankInvokerType;
  }
  return "other";
}

/**
 * Strip origin, query string, and hash fragments, and normalize Vite bundle
 * hashes (`index-Ab12Cd34.js` -> `index-[hash].js`). Non-asset page URLs
 * (which may embed server slugs, channel IDs, or message IDs) and browser
 * extension scripts collapse to `"external"`.
 */
export function sanitizeJankSourceFile(raw: unknown, hasScript = true): string {
  if (!hasScript) return "none";
  if (typeof raw !== "string") return "external";
  const trimmed = raw.trim();
  if (!trimmed) return "inline";

  let pathname = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "app:") {
        return "external";
      }
      pathname = parsed.pathname;
    } catch {
      return "external";
    }
  } else {
    pathname = trimmed.split(/[?#]/, 1)[0] ?? "";
  }

  pathname = pathname.split(/[?#]/, 1)[0] ?? "";
  const slash = pathname.lastIndexOf("/");
  const dir = slash >= 0 ? pathname.slice(0, slash) : "";
  const file = slash >= 0 ? pathname.slice(slash + 1) : pathname;
  if (!file) return "external";

  const jsExtMatch = /\.(m?js)$/i.exec(file);
  if (jsExtMatch) {
    const ext = jsExtMatch[1]!.toLowerCase();
    const stem = file.slice(0, -jsExtMatch[0].length);
    const inAssetsDir = dir.endsWith("/assets") || dir === "assets";
    const bareHashedChunk = dir === "" && ASSET_HASH_RE.test(stem) && /[0-9A-Z]/.test(stem.slice(-8));
    if ((inAssetsDir || bareHashedChunk) && ASSET_HASH_RE.test(stem)) {
      const name = stem.replace(ASSET_HASH_RE, "");
      if (/^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
        return `${name}-[hash].${ext}`;
      }
    }
  }

  // Dev-server / unit-test source module under /src/
  if (pathname.includes("/src/") && /^[A-Za-z0-9_.-]{1,64}\.(?:tsx?|jsx?|m?js)$/i.test(file)) {
    if (!HEX_RUN_RE.test(file) && !DIGIT_RUN_RE.test(file)) {
      return file;
    }
  }

  return "external";
}

/**
 * Extract a clean JS function identifier only. Empty names map to `"anonymous"`,
 * absent scripts to `"none"`, and anything containing spaces, URLs, quotes, or
 * UUID-like hex/digit runs collapses to `"other"`.
 */
export function sanitizeJankFunctionName(raw: unknown, hasScript = true): string {
  if (!hasScript) return "none";
  if (typeof raw !== "string") return "anonymous";
  const stripped = raw.trim().replace(/^(?:async|get|set)\s+/, "");
  if (!stripped) return "anonymous";
  if (!/^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/.test(stripped)) return "other";
  if (HEX_RUN_RE.test(stripped) || DIGIT_RUN_RE.test(stripped)) return "other";
  return stripped;
}

/**
 * Sanitize W3C LoAF `PerformanceScriptTiming.invoker`:
 *   - `classic-script` / `module-script`: normalized via `sanitizeJankSourceFile`
 *     (because browsers put the raw script URL in `invoker`).
 *   - `event-listener` (`DIV#msg-uuid.cls.onclick`, `TEXTAREA[...].oninput`):
 *     retains ONLY `<SafeTagOrTarget>.on<event>`, stripping all `#id`, `.class`,
 *     `[attr]`, URLs, and custom tag names.
 *   - `user-callback` / `resolve-promise` / `reject-promise`: allows only pure
 *     alphabetic Web API tokens (`TimerHandler:setTimeout`, `FrameRequestCallback`,
 *     `Promise.resolve`, `Response.json.then`), else `"other"`.
 */
export function sanitizeJankInvoker(raw: unknown, invokerType: WebJankInvokerType): string {
  if (invokerType === "none") return "none";
  if (typeof raw !== "string") return "other";
  const trimmed = raw.trim();
  if (!trimmed) return "other";

  if (invokerType === "classic-script" || invokerType === "module-script") {
    return sanitizeJankSourceFile(trimmed, true);
  }

  const listenerMatch = /^([\s\S]+)\.on([A-Za-z]{1,32})$/.exec(trimmed);
  if (listenerMatch) {
    const rawTarget = listenerMatch[1]!.trim();
    const eventName = listenerMatch[2]!.toLowerCase();
    // Strip everything from the first #, ., [, (, :, space, quote, or slash.
    const head = rawTarget.split(/[#.[(:\s"'/\\]/, 1)[0] ?? "";
    const knownTarget = SAFE_EVENT_TARGETS.get(head.toLowerCase());
    if (knownTarget) return `${knownTarget}.on${eventName}`;
    const upper = head.toUpperCase();
    if (SAFE_HTML_TAGS.has(upper)) return `${upper}.on${eventName}`;
    return `Element.on${eventName}`;
  }

  // Pure alphabetic API callback / promise descriptors (no digits, hyphens, spaces, or IDs).
  if (/^[A-Za-z]{1,32}(?:[.:][A-Za-z]{1,32}){0,2}$/.test(trimmed)) {
    return trimmed;
  }

  return "other";
}

function isClosedActiveSurface(value: string | null): value is WebJankActiveSurface {
  return value !== null && (WEB_JANK_ACTIVE_SURFACES as readonly string[]).includes(value);
}

function resolveComposerSurface(composerNode: Element, doc: Document): WebJankActiveSurface {
  const attr = composerNode.getAttribute("data-composer-autocomplete");
  if (attr === "mention") return "composer_mention";
  if (attr === "channel") return "composer_channel";

  // Check enclosing composer form/column (or document fallback) for mounted autocomplete popovers.
  const scope = composerNode.closest("form") ?? composerNode.parentElement ?? doc;
  if (scope.querySelector?.('[data-testid="mention-autocomplete-popover"]')) {
    return "composer_mention";
  }
  if (scope.querySelector?.('[data-testid="channel-autocomplete-popover"]')) {
    return "composer_channel";
  }
  return "composer";
}

/**
 * Classify the currently focused/active UI region into a strict closed enum.
 * Walks ancestor attributes from `document.activeElement` only — never reads
 * `textContent`, `value`, `id`, `href`, channel names, or entity IDs.
 */
export function classifyActiveSurface(doc?: Document | null): WebJankActiveSurface {
  try {
    const targetDoc = doc === undefined ? (typeof document !== "undefined" ? document : null) : doc;
    if (!targetDoc) return "other";
    return classifySurfaceOf(targetDoc.activeElement, targetDoc);
  } catch {
    return "other";
  }
}

/** The closed UI region an element sits in (the same walk as `classifyActiveSurface`). */
export function classifySurfaceOf(element: Element | null | undefined, targetDoc: Document): WebJankActiveSurface {
  try {
    if (!element) return "other";
    let cursor: Element | null = element;
    while (cursor) {
      const explicit = cursor.getAttribute?.("data-jank-surface") ?? null;
      if (isClosedActiveSurface(explicit)) return explicit;

      const testId = cursor.getAttribute?.("data-testid") ?? "";
      if (testId === "mention-autocomplete-popover") return "composer_mention";
      if (testId === "channel-autocomplete-popover") return "composer_channel";
      if (
        testId === "composer-frame" ||
        testId === "composer-textarea" ||
        cursor.hasAttribute?.("data-composer-frame-edge")
      ) {
        return resolveComposerSurface(
          testId === "composer-frame" ? cursor : (cursor.closest?.('[data-testid="composer-frame"]') ?? cursor),
          targetDoc,
        );
      }

      if (
        testId.startsWith("artifact-") ||
        testId.startsWith("artifacts-") ||
        testId === "shell-artifact-float"
      ) {
        return "artifact";
      }

      if (
        testId === "tasks-page" ||
        testId.startsWith("tasks-page-") ||
        testId === "tasks-route" ||
        cursor.hasAttribute?.("data-tasks-page")
      ) {
        return "tasks";
      }

      if (
        testId === "activity-nothing-open" ||
        testId === "threads-inbox" ||
        testId.startsWith("inbox-")
      ) {
        return "activity";
      }

      if (
        testId.startsWith("computers-rack-") ||
        testId.startsWith("mobile-computers-")
      ) {
        return "computers";
      }

      if (testId.startsWith("members-")) {
        return "members";
      }

      if (testId.startsWith("saved-")) {
        return "saved";
      }

      const role = cursor.getAttribute?.("role") ?? "";
      if (
        role === "dialog" ||
        role === "alertdialog" ||
        cursor.getAttribute?.("aria-modal") === "true" ||
        testId === "task-thread-modal" ||
        testId === "image-lightbox" ||
        testId === "announcement-modal"
      ) {
        return "modal";
      }

      if (
        testId === "thread-side-column" ||
        testId === "read-only-thread-panel" ||
        testId.startsWith("thread-panel")
      ) {
        return "thread_panel";
      }

      if (testId === "message-content-surface" || testId === "thread-main-column") {
        return "timeline";
      }

      if (
        testId === "sidebar-root" ||
        testId === "shell-sidebar-column" ||
        testId === "sidebar-scroll-surface"
      ) {
        return "sidebar";
      }

      cursor = cursor.parentElement;
    }
    return "other";
  } catch {
    return "other";
  }
}

function clampNonNegativeMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function pickDominantScript(scripts: readonly LoAFScriptTimingLike[] | undefined): LoAFScriptTimingLike | null {
  if (!Array.isArray(scripts) || scripts.length === 0) return null;
  let best: LoAFScriptTimingLike | null = null;
  let bestDuration = -1;
  for (const script of scripts) {
    if (!script || typeof script !== "object") continue;
    const dur = typeof script.duration === "number" && Number.isFinite(script.duration) ? script.duration : 0;
    if (dur > bestDuration) {
      bestDuration = dur;
      best = script;
    }
  }
  return best;
}

/** `phone` under the mobile layout breakpoint (767 px), else `computer`. */
export function formFactor(): "phone" | "computer" {
  try {
    return window.matchMedia?.("(max-width: 767px)").matches ? "phone" : "computer";
  } catch {
    return "computer";
  }
}

/** Closed page kind of the current location; never the path itself. */
export function classifyRouteKind(path?: string | null): WebJankRouteKind {
  try {
    const raw = path ?? (typeof location !== "undefined" ? `${location.pathname}${location.search}` : null);
    if (!raw) return "other";
    const target = viewSwitchForPath(raw)?.target;
    return target && (WEB_JANK_ROUTE_KINDS as readonly string[]).includes(target) ? (target as WebJankRouteKind) : "other";
  } catch {
    return "other";
  }
}

function sumScriptDurations(scripts: readonly LoAFScriptTimingLike[]): number {
  let total = 0;
  for (const script of scripts) {
    if (script && typeof script.duration === "number" && Number.isFinite(script.duration) && script.duration > 0) total += script.duration;
  }
  return Math.round(total);
}

/** The frame's longest scripts, `invoker_type|function|file|ms` joined by `;`, each part sanitized; `none` without scripts. */
export function summarizeTopScripts(scripts: readonly LoAFScriptTimingLike[] | undefined, limit = JANK_TOP_SCRIPTS): string {
  if (!Array.isArray(scripts) || scripts.length === 0) return "none";
  const ranked = scripts
    .filter((script): script is LoAFScriptTimingLike => Boolean(script) && typeof script === "object")
    .map((script) => ({ script, ms: clampNonNegativeMs(script.duration) }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit);
  if (ranked.length === 0) return "none";
  return ranked
    .map(({ script, ms }) => {
      const type = sanitizeJankInvokerType(script.invokerType, true);
      return `${type}|${sanitizeJankFunctionName(script.sourceFunctionName)}|${sanitizeJankSourceFile(script.sourceURL)}|${ms}`;
    })
    .join(";");
}

export interface JankPointerState {
  /** `event.timeStamp` of the last pointermove (performance.now timeline), or null. */
  lastMoveMs: number | null;
  /** When the current run of moves (no gap over the window) began. */
  moveRunStartMs: number | null;
  /**
   * The run before it. A move right after a multi-second freeze starts a new run before the LoAF callback runs,
   * so the run that overlapped the frame is kept here.
   */
  prevMoveRunStartMs: number | null;
  prevLastMoveMs: number | null;
  /** The element the pointer last entered. */
  hoverTarget: { deref(): Element | undefined } | null;
}

const pointer: JankPointerState = { lastMoveMs: null, moveRunStartMs: null, prevMoveRunStartMs: null, prevLastMoveMs: null, hoverTarget: null };

/** Whether the pointer was moving around the frame `[startTime, startTime + duration]`. */
export function pointerMovingDuring(state: JankPointerState, startTime: number, frameEnd: number): boolean {
  const overlaps = (runStart: number | null, runEnd: number | null): boolean =>
    runStart !== null && runEnd !== null && runEnd >= startTime - JANK_POINTER_MOVING_WINDOW_MS && runStart <= frameEnd;
  return overlaps(state.moveRunStartMs, state.lastMoveMs) || overlaps(state.prevMoveRunStartMs, state.prevLastMoveMs);
}

export function notePointerMove(state: JankPointerState, timeStamp: number): void {
  if (state.lastMoveMs === null || timeStamp - state.lastMoveMs > JANK_POINTER_MOVING_WINDOW_MS) {
    state.prevMoveRunStartMs = state.moveRunStartMs;
    state.prevLastMoveMs = state.lastMoveMs;
    state.moveRunStartMs = timeStamp;
  }
  state.lastMoveMs = timeStamp;
}

export function buildWebJankAttrs(
  entry: LoAFEntryLike,
  suppressedCount: number,
  doc?: Document | null,
): WebJankAttrs {
  const startTime = typeof entry.startTime === "number" && Number.isFinite(entry.startTime) ? entry.startTime : 0;
  const duration = clampNonNegativeMs(entry.duration);
  const frameEnd = startTime + (typeof entry.duration === "number" && Number.isFinite(entry.duration) ? entry.duration : 0);

  const renderStart = typeof entry.renderStart === "number" && Number.isFinite(entry.renderStart) ? entry.renderStart : 0;
  const styleStart =
    typeof entry.styleAndLayoutStart === "number" && Number.isFinite(entry.styleAndLayoutStart)
      ? entry.styleAndLayoutStart
      : 0;

  const renderDurationMs = renderStart > 0 ? clampNonNegativeMs(frameEnd - renderStart) : 0;
  const styleAndLayoutDurationMs = styleStart > 0 ? clampNonNegativeMs(frameEnd - styleStart) : 0;

  const scripts = Array.isArray(entry.scripts) ? entry.scripts : [];
  const topScript = pickDominantScript(scripts);
  const hasScript = topScript !== null;
  const invokerType = sanitizeJankInvokerType(topScript?.invokerType, hasScript);

  const targetDoc = doc === undefined ? (typeof document !== "undefined" ? document : null) : doc;

  return {
    duration_ms: duration,
    blocking_duration_ms: clampNonNegativeMs(entry.blockingDuration),
    render_duration_ms: renderDurationMs,
    style_and_layout_duration_ms: styleAndLayoutDurationMs,
    script_count: scripts.length,
    top_script_duration_ms: hasScript ? clampNonNegativeMs(topScript.duration) : 0,
    invoker_type: invokerType,
    invoker: sanitizeJankInvoker(topScript?.invoker, invokerType),
    source_function_name: sanitizeJankFunctionName(topScript?.sourceFunctionName, hasScript),
    source_file: sanitizeJankSourceFile(topScript?.sourceURL, hasScript),
    active_surface: classifyActiveSurface(targetDoc),
    script_total_duration_ms: sumScriptDurations(scripts),
    top_scripts: summarizeTopScripts(scripts),
    route_kind: classifyRouteKind(),
    pointer_moving: pointerMovingDuring(pointer, startTime, frameEnd),
    hover_surface: hoverSurface(targetDoc),
    suppressed_count: Math.max(0, Math.round(suppressedCount)),
    visibility: targetDoc?.visibilityState === "hidden" ? "hidden" : "visible",
    browser_family: authBootBrowserBucketFromUserAgent(typeof navigator === "undefined" ? null : navigator.userAgent),
    form_factor: formFactor(),
    platform: clientPlatformHint(),
  };
}

function hoverSurface(targetDoc: Document | null): WebJankActiveSurface | "none" {
  const target = pointer.hoverTarget?.deref();
  if (!target || !targetDoc || !target.isConnected) return "none";
  return classifySurfaceOf(target, targetDoc);
}

function installPointerTracking(): () => void {
  try {
    const onMove = (event: Event): void => {
      notePointerMove(pointer, event.timeStamp);
    };
    const onOver = (event: Event): void => {
      const target = event.target;
      if (pointer.hoverTarget?.deref() === target) return;
      if (typeof WeakRef !== "undefined" && target && typeof (target as Element).getAttribute === "function") {
        pointer.hoverTarget = new WeakRef(target as Element);
      }
    };
    // The pointer left the window (pointerleave does not bubble: it fires on the root element itself).
    const onLeave = (event: Event): void => {
      if (event.target === document.documentElement) pointer.hoverTarget = null;
    };
    const options: AddEventListenerOptions = { capture: true, passive: true };
    const root = document.documentElement;
    document.addEventListener("pointermove", onMove, options);
    document.addEventListener("pointerover", onOver, options);
    root?.addEventListener("pointerleave", onLeave, { passive: true });
    return () => {
      document.removeEventListener("pointermove", onMove, options);
      document.removeEventListener("pointerover", onOver, options);
      root?.removeEventListener("pointerleave", onLeave);
    };
  } catch {
    return () => {};
  }
}

const defaultEmitter: WebJankEmitter = (name, attrs) => {
  emitWebEvent(name, { ...attrs, ...machineTraceAttrs() });
};

let emitter: WebJankEmitter = defaultEmitter;
let clock: () => number = () =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
let observerCtorOverride: typeof PerformanceObserver | null | undefined;

let started = false;
let detach: () => void = () => {};
let tokens = JANK_MAX_BURST;
let lastRefillMs: number | null = null;
let suppressedCount = 0;
let sessionEmittedCount = 0;

function consumeRateLimitToken(nowMs: number): boolean {
  if (sessionEmittedCount >= JANK_SESSION_CAP) return false;
  if (lastRefillMs === null) {
    lastRefillMs = nowMs;
  } else if (nowMs > lastRefillMs) {
    const elapsed = nowMs - lastRefillMs;
    const added = elapsed / TOKEN_REFILL_MS;
    tokens = Math.min(JANK_MAX_BURST, tokens + added);
    lastRefillMs = nowMs;
  }
  if (tokens >= 1) {
    tokens -= 1;
    return true;
  }
  return false;
}

function handleLoAFEntry(entry: LoAFEntryLike, disconnectObserver: () => void): void {
  if (typeof entry.duration !== "number" || !Number.isFinite(entry.duration)) return;
  if (entry.duration < JANK_DURATION_THRESHOLD_MS) return;

  const nowMs = clock();
  if (!consumeRateLimitToken(nowMs)) {
    suppressedCount += 1;
    if (sessionEmittedCount >= JANK_SESSION_CAP) disconnectObserver();
    return;
  }

  const carriedSuppressed = suppressedCount;
  suppressedCount = 0;
  sessionEmittedCount += 1;
  emitter(WEB_JANK_EVENT, buildWebJankAttrs(entry, carriedSuppressed));

  if (sessionEmittedCount >= JANK_SESSION_CAP) {
    disconnectObserver();
  }
}

/**
 * Start observing W3C `long-animation-frame` entries once per page load.
 * Cleanly no-ops in SSR or browsers without `long-animation-frame` support.
 */
export function startWebJank(): void {
  if (started) return;
  if (typeof document === "undefined" || typeof window === "undefined") return;
  started = true;

  const ObserverCtor =
    observerCtorOverride !== undefined
      ? observerCtorOverride
      : ((globalThis as { PerformanceObserver?: typeof PerformanceObserver }).PerformanceObserver ?? null);

  if (!ObserverCtor) return;

  try {
    const supported = ObserverCtor.supportedEntryTypes;
    if (!Array.isArray(supported) || !supported.includes("long-animation-frame")) {
      return;
    }

    let disconnected = false;
    let obs: PerformanceObserver | null = null;
    let removePointerTracking = (): void => {};
    const disconnectObserver = () => {
      if (disconnected) return;
      disconnected = true;
      removePointerTracking();
      try {
        obs?.disconnect();
      } catch {
        // Ignore disconnect error.
      }
    };

    obs = new ObserverCtor((list) => {
      try {
        for (const entry of list.getEntries()) {
          if (disconnected) break;
          handleLoAFEntry(entry as unknown as LoAFEntryLike, disconnectObserver);
        }
      } catch {
        // Telemetry must never affect the app.
      }
    });
    obs.observe({ type: "long-animation-frame", buffered: true });
    removePointerTracking = installPointerTracking();
    detach = disconnectObserver;
  } catch {
    // Unsupported or blocked observer: clean no-op.
  }
}

/** Test seam: reset module state and optionally inject emitter, clock, and PerformanceObserver. */
export function __resetWebJankForTest(options?: {
  emitter?: WebJankEmitter | null;
  clock?: (() => number) | null;
  observerCtor?: typeof PerformanceObserver | null;
}): void {
  detach();
  detach = () => {};
  emitter = options?.emitter ?? defaultEmitter;
  clock =
    options?.clock ??
    (() => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()));
  observerCtorOverride = options && "observerCtor" in options ? options.observerCtor : undefined;

  started = false;
  tokens = JANK_MAX_BURST;
  lastRefillMs = null;
  suppressedCount = 0;
  sessionEmittedCount = 0;
  pointer.lastMoveMs = null;
  pointer.moveRunStartMs = null;
  pointer.prevMoveRunStartMs = null;
  pointer.prevLastMoveMs = null;
  pointer.hoverTarget = null;
}
