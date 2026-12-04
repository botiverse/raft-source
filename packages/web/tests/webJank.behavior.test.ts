import assert from "node:assert/strict";
import "./helpers/domSetup";
import {
  __resetWebJankForTest,
  classifyActiveSurface,
  JANK_DURATION_THRESHOLD_MS,
  JANK_MAX_BURST,
  JANK_SESSION_CAP,
  sanitizeJankFunctionName,
  sanitizeJankInvoker,
  sanitizeJankInvokerType,
  sanitizeJankSourceFile,
  startWebJank,
  WEB_JANK_ACTIVE_SURFACES,
  classifyRouteKind,
  summarizeTopScripts,
} from "../src/observability/webJank";
import type { LoAFEntryLike, WebJankAttrs } from "../src/observability/webJank";

interface ObserverInstance {
  type: string;
  buffered: boolean;
  cb: (list: { getEntries: () => PerformanceEntry[] }) => void;
  disconnected: boolean;
}

let events: WebJankAttrs[] = [];
let nowMs = 0;
let observers: ObserverInstance[] = [];
let supportedTypes: string[] = ["long-animation-frame"];

class FakePerformanceObserver {
  static get supportedEntryTypes(): string[] {
    return supportedTypes;
  }

  private instance: ObserverInstance | null = null;
  private cb: (list: { getEntries: () => PerformanceEntry[] }) => void;

  constructor(cb: (list: { getEntries: () => PerformanceEntry[] }) => void) {
    this.cb = cb;
  }

  observe(options: PerformanceObserverInit): void {
    const type = options.type ?? "";
    this.instance = {
      type,
      buffered: Boolean(options.buffered),
      cb: this.cb,
      disconnected: false,
    };
    observers.push(this.instance);
  }

  disconnect(): void {
    if (this.instance) this.instance.disconnected = true;
  }
}

function deliverLoAF(entries: LoAFEntryLike[]): void {
  for (const obs of observers) {
    if (!obs.disconnected && obs.type === "long-animation-frame") {
      obs.cb({ getEntries: () => entries as unknown as PerformanceEntry[] });
    }
  }
}

beforeEach(() => {
  events = [];
  nowMs = 1_000;
  observers = [];
  supportedTypes = ["long-animation-frame"];
  document.body.innerHTML = "";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  __resetWebJankForTest({
    emitter: (_name, attrs) => {
      events.push(attrs);
    },
    clock: () => nowMs,
    observerCtor: FakePerformanceObserver as unknown as typeof PerformanceObserver,
  });
});

afterEach(() => {
  __resetWebJankForTest();
  document.body.innerHTML = "";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});

test("no-ops cleanly when PerformanceObserver or long-animation-frame is unsupported", () => {
  supportedTypes = ["largest-contentful-paint", "longtask"];
  startWebJank();
  assert.equal(observers.length, 0);

  __resetWebJankForTest({
    emitter: (_name, attrs) => events.push(attrs),
    observerCtor: null,
  });
  startWebJank();
  assert.equal(observers.length, 0);
  assert.equal(events.length, 0);
});

test("filters sub-threshold frames and extracts dominant script timing with bundle hash and PII scrubbing", () => {
  const form = document.createElement("form");
  const mentionList = document.createElement("div");
  mentionList.setAttribute("data-testid", "mention-autocomplete-popover");
  mentionList.textContent = "@secret-handle Alice Secret";
  const frame = document.createElement("div");
  frame.setAttribute("data-testid", "composer-frame");
  frame.setAttribute("data-composer-autocomplete", "mention");
  const textarea = document.createElement("textarea");
  textarea.setAttribute("data-testid", "composer-textarea");
  textarea.id = "composer-c0ffee00-1111-4222-8333-446655440000";
  textarea.value = "Hey @secret-handle check #private-ops";
  frame.appendChild(textarea);
  form.appendChild(mentionList);
  form.appendChild(frame);
  document.body.appendChild(form);
  textarea.focus();

  startWebJank();
  assert.equal(observers.length, 1);
  assert.equal(observers[0]!.buffered, true);

  // Frame below 200 ms threshold is ignored and consumes no rate-limit budget.
  deliverLoAF([
    {
      entryType: "long-animation-frame",
      startTime: 100,
      duration: JANK_DURATION_THRESHOLD_MS - 1,
      blockingDuration: 140,
      scripts: [{ duration: 150, invokerType: "event-listener", invoker: "TEXTAREA.oninput" }],
    },
  ]);
  assert.equal(events.length, 0);

  // Slow frame >= 200 ms picks the longest script entry and strips all PII/tokens/hashes.
  deliverLoAF([
    {
      entryType: "long-animation-frame",
      startTime: 500,
      duration: 342.4,
      blockingDuration: 281.7,
      renderStart: 760,
      styleAndLayoutStart: 790,
      scripts: [
        {
          duration: 38,
          invokerType: "user-callback",
          invoker: "TimerHandler:setTimeout",
          sourceFunctionName: "flushMicroWork",
          sourceURL: "https://app.raft.build/assets/vendor-11223344.js",
        },
        {
          duration: 214.6,
          invokerType: "event-listener",
          invoker: "TEXTAREA#composer-c0ffee00-1111-4222-8333-446655440000.secret-class.oninput",
          sourceFunctionName: "rankMentionCandidates",
          sourceURL: "https://app.raft.build/assets/MessageInput-Ab12Cd34.js?token=secret-jwt#L99",
        },
      ],
    },
  ]);

  assert.equal(events.length, 1);
  const ev = events[0]!;
  assert.equal(ev.duration_ms, 342);
  assert.equal(ev.blocking_duration_ms, 282);
  // frameEnd = 500 + 342.4 = 842.4 -> render = 82.4 -> 82, styleAndLayout = 52.4 -> 52
  assert.equal(ev.render_duration_ms, 82);
  assert.equal(ev.style_and_layout_duration_ms, 52);
  assert.equal(ev.script_count, 2);
  assert.equal(ev.top_script_duration_ms, 215);
  assert.equal(ev.invoker_type, "event-listener");
  assert.equal(ev.invoker, "TEXTAREA.oninput");
  assert.equal(ev.source_function_name, "rankMentionCandidates");
  assert.equal(ev.source_file, "MessageInput-[hash].js");
  assert.equal(ev.active_surface, "composer_mention");
  assert.equal(ev.suppressed_count, 0);
  assert.equal(ev.visibility, "visible");
  assert.equal(ev.script_total_duration_ms, 253);
  assert.equal(
    ev.top_scripts,
    "event-listener|rankMentionCandidates|MessageInput-[hash].js|215;user-callback|flushMicroWork|vendor-[hash].js|38",
  );
  assert.equal(ev.pointer_moving, false);
  assert.equal(ev.hover_surface, "none");

  const serialized = JSON.stringify(ev);
  assert.equal(serialized.includes("c0ffee00"), false, "no element UUID");
  assert.equal(serialized.includes("secret-jwt"), false, "no URL query token");
  assert.equal(serialized.includes("Ab12Cd34"), false, "no raw Vite bundle hash");
  assert.equal(serialized.includes("secret-handle"), false, "no user input or handle");
  assert.equal(serialized.includes("private-ops"), false, "no channel name");
  assert.equal(serialized.includes("app.raft.build"), false, "no origin");
});

test("sanitizes source files, function names, and invokers across hostile inputs", () => {
  assert.equal(
    sanitizeJankSourceFile("https://app.raft.build/assets/index-Dx1-AbC_.js?auth=tok#frag"),
    "index-[hash].js",
  );
  assert.equal(
    sanitizeJankSourceFile("app://raft/assets/app-shell-9Z8y7X6w.mjs"),
    "app-shell-[hash].mjs",
  );
  assert.equal(
    sanitizeJankSourceFile("https://app.raft.build/s/acme/channel/550e8400-e29b-41d4-a716-446655440000?msg=abc"),
    "external",
  );
  assert.equal(sanitizeJankSourceFile("chrome-extension://ext-id/content.js"), "external");
  assert.equal(sanitizeJankSourceFile("http://localhost:5173/src/features/composer/MessageInput.tsx?t=123"), "MessageInput.tsx");
  assert.equal(sanitizeJankSourceFile(""), "inline");
  assert.equal(sanitizeJankSourceFile("", false), "none");

  assert.equal(sanitizeJankFunctionName("async updateChannelRows"), "updateChannelRows");
  assert.equal(sanitizeJankFunctionName(""), "anonymous");
  assert.equal(sanitizeJankFunctionName("fn_550e8400e29b", true), "other");
  assert.equal(sanitizeJankFunctionName("bad name with spaces", true), "other");
  assert.equal(sanitizeJankFunctionName("ignored", false), "none");

  assert.equal(sanitizeJankInvokerType("resolve-promise", true), "resolve-promise");
  assert.equal(sanitizeJankInvokerType("custom-invoker", true), "other");
  assert.equal(sanitizeJankInvokerType("event-listener", false), "none");

  assert.equal(
    sanitizeJankInvoker('DIV[data-msg="secret"].onclick', "event-listener"),
    "DIV.onclick",
  );
  assert.equal(
    sanitizeJankInvoker("custom-widget#user-alice.onkeydown", "event-listener"),
    "Element.onkeydown",
  );
  assert.equal(sanitizeJankInvoker("Window.onpopstate", "event-listener"), "Window.onpopstate");
  assert.equal(sanitizeJankInvoker("TimerHandler:setTimeout", "user-callback"), "TimerHandler:setTimeout");
  assert.equal(sanitizeJankInvoker("FrameRequestCallback", "user-callback"), "FrameRequestCallback");
  assert.equal(sanitizeJankInvoker("Response.json.then", "resolve-promise"), "Response.json.then");
  assert.equal(
    sanitizeJankInvoker("https://app.raft.build/assets/index-Ab12Cd34.js?token=1", "module-script"),
    "index-[hash].js",
  );
  assert.equal(
    sanitizeJankInvoker("Reply to @alice in #secret-channel (550e8400)", "user-callback"),
    "other",
  );
});

test("classifies closed-set active_surface including @/# composer autocomplete, panels, modals, and artifacts", () => {
  // Plain composer, #channel autocomplete, and @mention popover fallback via form querySelector
  document.body.innerHTML = `
    <form>
      <div id="ac-slot"></div>
      <div data-testid="composer-frame">
        <textarea id="composer-box" data-testid="composer-textarea"></textarea>
      </div>
    </form>
  `;
  const composerBox = document.getElementById("composer-box") as HTMLTextAreaElement;
  const composerFrame = document.querySelector('[data-testid="composer-frame"]')!;
  const acSlot = document.getElementById("ac-slot")!;

  composerBox.focus();
  assert.equal(classifyActiveSurface(document), "composer");

  // Mounted #channel popover without attribute on frame still classifies as composer_channel
  acSlot.innerHTML = `<div data-testid="channel-autocomplete-popover">#secret-channel</div>`;
  assert.equal(classifyActiveSurface(document), "composer_channel");

  // Mounted @mention popover classifies as composer_mention
  acSlot.innerHTML = `<div data-testid="mention-autocomplete-popover">@alice</div>`;
  assert.equal(classifyActiveSurface(document), "composer_mention");

  // Attribute on composer-frame classifies even before popover DOM mounts
  acSlot.innerHTML = "";
  composerFrame.setAttribute("data-composer-autocomplete", "channel");
  assert.equal(classifyActiveSurface(document), "composer_channel");

  // Other structural surfaces
  const cases: Array<{ html: string; expected: (typeof WEB_JANK_ACTIVE_SURFACES)[number] }> = [
    { html: `<div data-testid="thread-side-column"><button id="t">x</button></div>`, expected: "thread_panel" },
    { html: `<div data-testid="message-content-surface"><button id="t">x</button></div>`, expected: "timeline" },
    { html: `<div data-testid="sidebar-root"><button id="t">x</button></div>`, expected: "sidebar" },
    { html: `<div role="dialog"><button id="t">x</button></div>`, expected: "modal" },
    { html: `<div data-testid="artifact-comment-thread"><button id="t">x</button></div>`, expected: "artifact" },
    { html: `<div data-testid="tasks-page"><button id="t">x</button></div>`, expected: "tasks" },
    { html: `<div data-testid="inbox-list"><button id="t">x</button></div>`, expected: "activity" },
    { html: `<div data-testid="computers-rack-overview"><button id="t">x</button></div>`, expected: "computers" },
    { html: `<div data-testid="members-counts"><button id="t">x</button></div>`, expected: "members" },
    { html: `<div data-testid="saved-list-scroller"><button id="t">x</button></div>`, expected: "saved" },
    { html: `<div><button id="t">x</button></div>`, expected: "other" },
  ];

  for (const { html, expected } of cases) {
    document.body.innerHTML = html;
    (document.getElementById("t") as HTMLElement).focus();
    const surface = classifyActiveSurface(document);
    assert.equal(surface, expected);
    assert.ok(WEB_JANK_ACTIVE_SURFACES.includes(surface));
  }
});

test("enforces token-bucket burst/refill, tracks suppressed_count, and disconnects at session cap", () => {
  startWebJank();
  const slowEntry: LoAFEntryLike = {
    entryType: "long-animation-frame",
    startTime: 100,
    duration: 250,
    blockingDuration: 190,
    scripts: [],
  };

  // Initial burst of 3 emits immediately; 4th and 5th at same timestamp are suppressed.
  for (let i = 0; i < JANK_MAX_BURST + 2; i += 1) {
    deliverLoAF([slowEntry]);
  }
  assert.equal(events.length, JANK_MAX_BURST);
  assert.equal(events[0]!.suppressed_count, 0);
  assert.equal(events[0]!.invoker_type, "none");
  assert.equal(events[0]!.source_file, "none");

  // Advance 10s (1 refilled token at 6/min): emits 1 event carrying suppressed_count = 2.
  nowMs += 10_000;
  deliverLoAF([slowEntry]);
  assert.equal(events.length, JANK_MAX_BURST + 1);
  assert.equal(events[JANK_MAX_BURST]!.suppressed_count, 2);

  // Advance clock by 10s per frame until reaching JANK_SESSION_CAP (50 total).
  while (events.length < JANK_SESSION_CAP) {
    nowMs += 10_000;
    deliverLoAF([slowEntry]);
  }
  assert.equal(events.length, JANK_SESSION_CAP);
  assert.equal(observers[0]!.disconnected, true, "observer disconnects once session cap is reached");

  // Subsequent frames after session cap never emit even hours later.
  nowMs += 3_600_000;
  deliverLoAF([slowEntry]);
  assert.equal(events.length, JANK_SESSION_CAP);
});

test("records the page kind, a moving pointer and the region it hovers, never the path or the element", () => {
  assert.equal(classifyRouteKind("/s/acme/channel/c0ffee00-1111"), "channel");
  assert.equal(classifyRouteKind("/s/acme/dm/c0ffee00-1111"), "dm");
  assert.equal(classifyRouteKind("/s/acme/channel/abc?thread=abc:def"), "thread");
  assert.equal(classifyRouteKind("/s/acme/tasks"), "tasks");
  assert.equal(classifyRouteKind("/settings/profile"), "other");
  assert.equal(classifyRouteKind("::not a path::"), "other");

  const timeline = document.createElement("div");
  timeline.setAttribute("data-testid", "message-content-surface");
  const avatar = document.createElement("img");
  avatar.id = "avatar-c0ffee00-1111-4222";
  avatar.setAttribute("alt", "Alice Secret");
  timeline.appendChild(avatar);
  document.body.appendChild(timeline);

  startWebJank();
  avatar.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
  // Moves at 900..1_100 ms (a continuous run) around a frame at 1_000..1_400 ms.
  for (const t of [900, 1_000, 1_100]) {
    const move = new PointerEvent("pointermove", { bubbles: true });
    Object.defineProperty(move, "timeStamp", { value: t });
    document.dispatchEvent(move);
  }
  deliverLoAF([{ entryType: "long-animation-frame", startTime: 1_000, duration: 400, scripts: [] }]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.pointer_moving, true);
  assert.equal(events[0]!.hover_surface, "timeline");
  assert.equal(events[0]!.top_scripts, "none");
  assert.equal(events[0]!.script_total_duration_ms, 0);
  assert.ok((WEB_JANK_ACTIVE_SURFACES as readonly string[]).includes(events[0]!.hover_surface));
  const serialized = JSON.stringify(events[0]);
  assert.equal(serialized.includes("c0ffee00"), false);
  assert.equal(serialized.includes("Alice"), false);

  // A move right after a multi-second freeze (handled before the LoAF callback) must not hide the run that overlapped it.
  const after = new PointerEvent("pointermove", { bubbles: true });
  Object.defineProperty(after, "timeStamp", { value: 5_010 });
  document.dispatchEvent(after);
  nowMs += 60_000;
  deliverLoAF([{ entryType: "long-animation-frame", startTime: 1_000, duration: 4_000, scripts: [] }]);
  assert.equal(events.length, 2);
  assert.equal(events[1]!.pointer_moving, true);

  // The pointer left the window: no stale hover region.
  document.documentElement.dispatchEvent(new PointerEvent("pointerleave"));

  // A frame long after the last move: the pointer was resting.
  nowMs += 60_000;
  deliverLoAF([{ entryType: "long-animation-frame", startTime: 9_000, duration: 300, scripts: [] }]);
  assert.equal(events.length, 3);
  assert.equal(events[2]!.pointer_moving, false);
  assert.equal(events[2]!.hover_surface, "none");
});

test("top_scripts keeps the three longest scripts, sanitized", () => {
  const scripts = [
    { duration: 10, invokerType: "weird", sourceFunctionName: "a b", sourceURL: "chrome-extension://x/y.js" },
    { duration: 50, invokerType: "resolve-promise", sourceFunctionName: "load", sourceURL: "/assets/index-Ab12Cd34.js" },
    { duration: 30, invokerType: "user-callback", sourceFunctionName: "", sourceURL: "" },
    { duration: 5, invokerType: "event-listener", sourceFunctionName: "tiny", sourceURL: "/assets/index-Ab12Cd34.js" },
  ];
  assert.equal(
    summarizeTopScripts(scripts),
    "resolve-promise|load|index-[hash].js|50;user-callback|anonymous|inline|30;other|other|external|10",
  );
  assert.equal(summarizeTopScripts(undefined), "none");
});
