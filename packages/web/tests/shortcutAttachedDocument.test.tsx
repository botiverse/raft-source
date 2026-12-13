import "./helpers/domSetup";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { attachShortcutDocument, pushShortcutLayer, registerShortcutHandler, SHORTCUT_OWNER_ATTRIBUTE, SHORTCUT_SCOPE_ATTRIBUTE } from "../src/features/shortcuts/dispatcher";
import type { RegistrationOptions, ShortcutHandler } from "../src/features/shortcuts/dispatcher";
import type { ShortcutCommand } from "../src/features/shortcuts/registry";
import type { ShortcutCombo } from "../src/utils/keyboardShortcuts";

// #337 object windows: an object window's document is the main page's code's
// too, so the shortcut registry hears its keys (attachShortcutDocument): the
// same scopes, its own last press for a key on its <body>, and a global
// command typed there runs as usual and then tells the source (the host
// raises the main window).

type ChildWindow = Window & typeof globalThis;

const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");

function command(id: string, scope: ShortcutCommand["scope"]): ShortcutCommand {
  return { id, scope, group: "other", defaults: { all: [{ mod: true, key: "J" }] }, label: "keyboardShortcuts.search", rebindable: false, handler: "tests" };
}

/** Unregisters and layer closes a test left, run after it. */
const cleanups: Array<() => void> = [];

/** The jsdom windows a test made, closed after it. */
const windows: ChildWindow[] = [];

function childDocument(): { win: ChildWindow; doc: Document } {
  const win = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true }).window as unknown as ChildWindow;
  windows.push(win);
  return { win, doc: win.document };
}

/** Ctrl+J (the tests run as Windows) on `target`, from `target`'s own window; whether something took it. */
function pressCtrlJ(target: EventTarget, view: Window & typeof globalThis): boolean {
  const event = new view.KeyboardEvent("keydown", { key: "j", code: "KeyJ", ctrlKey: true, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Esc on `target`; whether something took it. */
function pressEscape(target: EventTarget, view: Window & typeof globalThis): boolean {
  const event = new view.KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

beforeEach(() => {
  Object.defineProperty(navigator, "platform", { configurable: true, value: "Win32" });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
  else delete (navigator as { platform?: string }).platform;
  document.body.replaceChildren();
  for (const win of windows.splice(0)) win.close();
});

// Both phases (#triage:#727): capture (the default) on the object window's own capture pass, bubble on its document.
for (const phase of ["capture", "bubble"] as const) test(`a global command (${phase} phase) typed in an attached document runs, then tells the source; detached, the document is not heard`, () => {
  const { win, doc } = childDocument();
  const ran: string[] = [];
  const told: string[] = [];
  const unregister = registerShortcutHandler(command("test-global", "global"), () => () => { ran.push("global"); }, { phase });
  const detach = attachShortcutDocument(doc, { onGlobalCommand: (taken) => told.push(taken.id) });
  try {
    const field = doc.createElement("div");
    doc.body.append(field);
    assert.equal(pressCtrlJ(field, win), true, "taken in the object window");
    assert.deepEqual(ran, ["global"]);
    assert.deepEqual(told, ["test-global"]);

    // The main document's keys run the command and tell no object window.
    assert.equal(pressCtrlJ(document.body, window as ChildWindow), true);
    assert.deepEqual(ran, ["global", "global"]);
    assert.deepEqual(told, ["test-global"]);

    detach();
    assert.equal(pressCtrlJ(field, win), false, "detached: not heard");
    assert.deepEqual(ran, ["global", "global"]);
  } finally {
    detach();
    unregister();
  }
});

test("a scoped command takes a key in its scope in the attached document, and that is not a global command", () => {
  const { win, doc } = childDocument();
  const ran: string[] = [];
  const told: string[] = [];
  const scope = doc.createElement("section");
  scope.setAttribute(SHORTCUT_SCOPE_ATTRIBUTE, "artifact");
  const inside = doc.createElement("button");
  scope.append(inside);
  doc.body.append(scope);
  const unregisterGlobal = registerShortcutHandler(command("test-global", "global"), () => () => { ran.push("global"); });
  const unregisterArtifact = registerShortcutHandler(command("test-artifact", "artifact"), () => () => { ran.push("artifact"); }, { node: () => scope, doc });
  const detach = attachShortcutDocument(doc, { onGlobalCommand: (taken) => told.push(taken.id) });
  try {
    assert.equal(pressCtrlJ(inside, win), true);
    assert.deepEqual(ran, ["artifact"], "the scope the key is in, before global");
    assert.deepEqual(told, []);
  } finally {
    detach();
    unregisterArtifact();
    unregisterGlobal();
  }
});

test("a key on the attached document's <body> goes to the scope last pressed in that document, not the main one's", () => {
  const { win, doc } = childDocument();
  const ran: string[] = [];
  const scope = doc.createElement("section");
  scope.setAttribute(SHORTCUT_SCOPE_ATTRIBUTE, "artifact");
  const inside = doc.createElement("button");
  scope.append(inside);
  doc.body.append(scope);
  // The main window's last press is in a thread.
  const mainThread = document.createElement("div");
  mainThread.setAttribute(SHORTCUT_SCOPE_ATTRIBUTE, "thread");
  document.body.append(mainThread);
  mainThread.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));

  const unregisterThread = registerShortcutHandler(command("test-thread", "thread"), () => () => { ran.push("thread"); });
  const unregisterArtifact = registerShortcutHandler(command("test-artifact", "artifact"), () => () => { ran.push("artifact"); }, { doc });
  const detach = attachShortcutDocument(doc);
  try {
    inside.dispatchEvent(new win.Event("pointerdown", { bubbles: true }));
    assert.equal(pressCtrlJ(doc.body, win), true);
    assert.deepEqual(ran, ["artifact"], "the object window's own last press");

    assert.equal(pressCtrlJ(document.body, window as ChildWindow), true);
    assert.deepEqual(ran, ["artifact", "thread"], "the main window's body still goes to the main window's last press");
  } finally {
    detach();
    unregisterArtifact();
    unregisterThread();
  }
});

for (const phase of ["capture", "bubble"] as const) test(`an ambient registration (${phase} phase) hears only keys typed in its own document`, () => {
  const { win, doc } = childDocument();
  const ran: string[] = [];
  const target = doc.createElement("div");
  doc.body.append(target);
  // The object window's first, the main window's last: the latest would win if documents were not told apart.
  const unregisterChild = registerShortcutHandler(command("test-child-find", "artifact"), () => () => { ran.push("child"); }, { ambient: true, doc, phase });
  const unregisterMain = registerShortcutHandler(command("test-main-find", "settings"), () => () => { ran.push("main"); }, { ambient: true, phase });
  const detach = attachShortcutDocument(doc);
  try {
    assert.equal(pressCtrlJ(target, win), true);
    assert.deepEqual(ran, ["child"], "the main window's ambient (Settings' find) is not the object window's");
    assert.equal(pressCtrlJ(document.body, window as ChildWindow), true);
    assert.deepEqual(ran, ["child", "main"], "nor the object window's the main window's");

    unregisterChild();
    assert.equal(pressCtrlJ(target, win), false, "with only the main window's ambient, the object window's key goes untaken");
    assert.deepEqual(ran, ["child", "main"]);
  } finally {
    detach();
    unregisterChild();
    unregisterMain();
  }
});

test("a layer takes Esc only in its own document; a modal layer hides its own document's commands, and a main-window modal also hides global commands typed elsewhere", () => {
  const { win, doc } = childDocument();
  const ran: string[] = [];
  const target = doc.createElement("div");
  doc.body.append(target);
  const closeChildLayer = pushShortcutLayer("dialog", { doc, onEscape: () => () => { ran.push("child-esc"); } });
  const detach = attachShortcutDocument(doc);
  try {
    assert.equal(pressEscape(document.body, window as ChildWindow), false, "the object window's dialog doesn't take the main window's Esc");
    assert.deepEqual(ran, []);
    assert.equal(pressEscape(target, win), true);
    assert.deepEqual(ran, ["child-esc"]);
  } finally {
    closeChildLayer();
  }

  const unregisterGlobal = registerShortcutHandler(command("test-global", "global"), () => () => { ran.push("global"); });
  const closeMainModal = pushShortcutLayer("dialog", { modal: true });
  try {
    // Global commands act on the main window, so its modal hides them wherever the key was typed.
    assert.equal(pressCtrlJ(target, win), false, "a modal dialog in the main window hides a global command typed in the object window");
    assert.deepEqual(ran, ["child-esc"]);
    assert.equal(pressCtrlJ(document.body, window as ChildWindow), false, "and in the main window, as before");
    assert.deepEqual(ran, ["child-esc"]);
  } finally {
    closeMainModal();
  }
  try {
    assert.equal(pressCtrlJ(target, win), true, "with the main window's modal closed, the object window's global key runs");
    assert.deepEqual(ran, ["child-esc", "global"]);
  } finally {
    unregisterGlobal();
    detach();
  }
});

// The phase a registration hears its key in (#triage:#727, dispatcher.ts `phase`):
// - capture (the default): before the page's own handlers, so one that stops the key's propagation (an overlay, a
//   popup: #triage:#721) can't swallow it;
// - but a key the element under the focus owns (`ownsKey`: a text field's typing and editing combos, a menu's / list's
//   / control's arrows, Enter and Space, anything inside `data-shortcut-owner`), or one an open bubble layer above
//   would hear, waits for the bubble pass: the owner or layer first, the shortcut only if they didn't take it;
// - bubble (opt-in): after the page's handlers, which can stop it, as every registration was before.
// A key one phase took isn't offered to the other; a key the capture registration declined goes on to bubble.

/** A global test command on `combo`; textField "always" so the registry's own text-field rule stays out of the way. */
function commandOn(id: string, combo: ShortcutCombo): ShortcutCommand {
  return { id, scope: "global", group: "other", defaults: { all: [combo] }, label: "keyboardShortcuts.search", rebindable: false, textField: "always", handler: "tests" };
}

/** Registers `cmd` (unregistered after the test) and records each run in `ran` under `name`. */
function register(ran: string[], name: string, cmd: ShortcutCommand, options: RegistrationOptions = {}, handler: ShortcutHandler = () => { ran.push(name); }): void {
  cleanups.push(registerShortcutHandler(cmd, () => handler, options));
}

function add<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Record<string, string> = {}, parent: Element = document.body): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  parent.append(element);
  return element;
}

/** A keydown on `target` as a person types it; whether something took it (defaultPrevented). */
function press(target: EventTarget, init: KeyboardEventInit): boolean {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

/** `element`'s own keydown handling, as a widget's: it records the key, then keeps it ("stop") or marks it handled ("prevent"). */
function handlesKeys(element: Element, ran: string[], how: "stop" | "prevent" | "ignore"): void {
  element.addEventListener("keydown", (event) => {
    ran.push(`own ${(event as KeyboardEvent).key}`);
    if (how === "stop") event.stopPropagation();
    if (how === "prevent") event.preventDefault();
  });
}

const CTRL_J: ShortcutCombo = { mod: true, key: "J" };
const ctrlJ: KeyboardEventInit = { key: "j", code: "KeyJ", ctrlKey: true };

test("capture is the default: the key reaches the shortcut although a popup stops its propagation", () => {
  const ran: string[] = [];
  register(ran, "capture", commandOn("test-capture", CTRL_J));
  const popup = add("div");
  handlesKeys(popup, ran, "stop");
  assert.equal(press(add("span", {}, popup), ctrlJ), true, "taken");
  assert.deepEqual(ran, ["capture", "own j"], "before the popup heard it");
});

test("bubble is opt-in: a handler that stops the key keeps it from the shortcut, as before", () => {
  const ran: string[] = [];
  register(ran, "bubble", commandOn("test-bubble", CTRL_J), { phase: "bubble" });
  const popup = add("div");
  handlesKeys(popup, ran, "stop");
  assert.equal(press(add("span", {}, popup), ctrlJ), false, "the popup kept it");
  assert.deepEqual(ran, ["own j"]);
  assert.equal(press(add("span"), ctrlJ), true, "elsewhere it is taken");
  assert.deepEqual(ran, ["own j", "bubble"]);
});

test("a key the capture pass took isn't offered again in the bubble pass; one it declined is", () => {
  const ran: string[] = [];
  let declines = false;
  register(ran, "bubble", commandOn("test-bubble", CTRL_J), { phase: "bubble" });
  register(ran, "capture", commandOn("test-capture", CTRL_J), {}, () => {
    ran.push("capture");
    if (declines) return false;
  });
  const target = add("span");
  assert.equal(press(target, ctrlJ), true);
  assert.deepEqual(ran, ["capture"], "taken once, in capture");

  declines = true;
  ran.length = 0;
  assert.equal(press(target, ctrlJ), true);
  assert.deepEqual(ran, ["capture", "bubble"], "declined in capture, the bubble registration takes it");
});

test("a modal layer hides global capture-phase shortcuts as it does bubble ones", () => {
  const ran: string[] = [];
  register(ran, "capture", commandOn("test-capture", CTRL_J));
  cleanups.push(pushShortcutLayer("dialog", { modal: true }));
  assert.equal(press(add("span"), ctrlJ), false);
  assert.deepEqual(ran, []);
});

test("a bubble layer's own keys come before a capture shortcut: a menu's arrow with the focus on the body", () => {
  const ran: string[] = [];
  register(ran, "capture", commandOn("test-arrow", { key: "ArrowDown" }));
  let menuTakes = true;
  cleanups.push(pushShortcutLayer("menu", { onKey: () => (event) => {
    if (event.key !== "ArrowDown" || !menuTakes) return;
    ran.push("menu");
    event.preventDefault();
    return true;
  } }));
  assert.equal(press(document.body, { key: "ArrowDown" }), true);
  assert.deepEqual(ran, ["menu"], "the menu moved; the shortcut never ran");

  menuTakes = false;
  ran.length = 0;
  assert.equal(press(document.body, { key: "ArrowDown" }), true);
  assert.deepEqual(ran, ["capture"], "a key the menu leaves goes on to the shortcut");
});

test("an Esc a bubble layer above takes doesn't reach a capture shortcut", () => {
  const ran: string[] = [];
  register(ran, "capture", commandOn("test-escape", { key: "Escape" }));
  const close = pushShortcutLayer("panel", { onEscape: () => () => { ran.push("panel"); } });
  assert.equal(press(document.body, { key: "Escape" }), true);
  assert.deepEqual(ran, ["panel"], "the panel closed; the shortcut never ran");
  close();

  ran.length = 0;
  press(document.body, { key: "Escape" });
  assert.deepEqual(ran, ["capture"], "with no layer, the shortcut has it");
});

test("in a text field a capture shortcut waits for the field's typing and editing combos, and doesn't wait for other combos", () => {
  const ran: string[] = [];
  register(ran, "ctrl+z", commandOn("test-undo", { mod: true, key: "Z" }));
  register(ran, "x", commandOn("test-x", { key: "X" }));
  register(ran, "ctrl+alt+q", commandOn("test-altgr", { mod: true, alt: true, key: "Q" }));
  register(ran, "f2", commandOn("test-f2", { key: "F2" }));
  register(ran, "ctrl+j", commandOn("test-j", CTRL_J));
  for (const tag of ["input", "textarea"] as const) {
    // A field that takes every key it hears, as an editor with its own handling does.
    const field = tag === "input" ? add("input", { type: "text" }) : add("textarea");
    handlesKeys(field, ran, "stop");
    ran.length = 0;
    press(field, { key: "z", code: "KeyZ", ctrlKey: true });
    press(field, { key: "я", code: "KeyZ", ctrlKey: true });
    press(field, { key: "x", code: "KeyX" });
    // AltGr+Q on Windows (Ctrl+Alt): "@" on a German layout.
    press(field, { key: "@", code: "KeyQ", ctrlKey: true, altKey: true });
    assert.deepEqual(ran, ["own z", "own я", "own x", "own @"], `${tag}: the field's own (Ctrl+Z on any layout, typing, AltGr): the shortcuts wait and the field keeps them`);
    ran.length = 0;
    press(field, { key: "F2", code: "F2" });
    press(field, ctrlJ);
    assert.deepEqual(ran, ["f2", "own F2", "ctrl+j", "own j"], `${tag}: a function key or another combo is the shortcut's, first`);
  }
});

test("an owned key the owner leaves goes on to the capture shortcut (it defers, not vetoes)", () => {
  const ran: string[] = [];
  register(ran, "ctrl+z", commandOn("test-undo", { mod: true, key: "Z" }));
  const field = add("input", { type: "text" });
  handlesKeys(field, ran, "ignore");
  assert.equal(press(field, { key: "z", code: "KeyZ", ctrlKey: true }), true);
  assert.deepEqual(ran, ["own z", "ctrl+z"], "after the field");

  const handled = add("input", { type: "text" });
  handlesKeys(handled, ran, "prevent");
  ran.length = 0;
  press(handled, { key: "z", code: "KeyZ", ctrlKey: true });
  assert.deepEqual(ran, ["own z"], "a key the owner marked handled stays the owner's");
});

const NAVIGATION = ["ArrowDown", "ArrowRight", "Home", "End", "Enter", " "];
const CONTROLS: Array<[string, () => Element]> = [
  ...["menu", "menuitem", "listbox", "option", "slider", "combobox", "grid", "tree"].map((role): [string, () => Element] => [`role=${role}`, () => add("div", { role, tabindex: "-1" })]),
  ...["button", "tab", "tablist", "radio", "radiogroup", "switch", "checkbox", "spinbutton", "toolbar", "scrollbar"].map((role): [string, () => Element] => [`role=${role}`, () => add("div", { role, tabindex: "-1" })]),
  ["<button>", () => add("button")],
  ["<a href>", () => add("a", { href: "#x" })],
  ["<summary>", () => add("summary", {}, add("details"))],
  ["<select>", () => add("select")],
  ["<input type=checkbox>", () => add("input", { type: "checkbox" })],
  ["<input type=range>", () => add("input", { type: "range" })],
  ["<video>", () => add("video")],
  ["<audio>", () => add("audio")],
];

for (const [name, make] of CONTROLS) {
  test(`${name} keeps its own navigation keys from capture shortcuts, not ⌘ / Ctrl combos`, () => {
    const ran: string[] = [];
    for (const key of NAVIGATION) register(ran, key, commandOn(`test-${key}`, { key }));
    register(ran, "ctrl+arrow", commandOn("test-ctrl-arrow", { mod: true, key: "ArrowDown" }));
    register(ran, "ctrl+j", commandOn("test-j", CTRL_J));
    const control = make();
    handlesKeys(control, ran, "stop");
    for (const key of NAVIGATION) press(control, { key });
    assert.deepEqual(ran, NAVIGATION.map((key) => `own ${key}`), "its own keys stay its own");
    ran.length = 0;
    press(control, { key: "ArrowDown", ctrlKey: true });
    press(control, ctrlJ);
    assert.deepEqual(ran, ["ctrl+arrow", "own ArrowDown", "ctrl+j", "own j"], "with ⌘ / Ctrl the key is the shortcut's, first");
  });
}

test("Esc inside a menu is the menu's; on a button it is the shortcut's", () => {
  const ran: string[] = [];
  register(ran, "escape", commandOn("test-escape", { key: "Escape" }));
  const menu = add("div", { role: "menu" });
  handlesKeys(menu, ran, "stop");
  press(add("span", {}, menu), { key: "Escape" });
  const button = add("button");
  handlesKeys(button, ran, "stop");
  press(button, { key: "Escape" });
  assert.deepEqual(ran, ["own Escape", "escape", "own Escape"]);
});

test(`${SHORTCUT_OWNER_ATTRIBUTE} has every key typed in it first: kept, the shortcut never runs; left, it runs after`, () => {
  const ran: string[] = [];
  register(ran, "capture", commandOn("test-capture", CTRL_J));
  const keeper = add("div", { [SHORTCUT_OWNER_ATTRIBUTE]: "" });
  handlesKeys(keeper, ran, "stop");
  assert.equal(press(add("span", {}, keeper), ctrlJ), false);
  assert.deepEqual(ran, ["own j"], "kept");

  const leaver = add("div", { [SHORTCUT_OWNER_ATTRIBUTE]: "" });
  handlesKeys(leaver, ran, "ignore");
  ran.length = 0;
  assert.equal(press(add("span", {}, leaver), ctrlJ), true);
  assert.deepEqual(ran, ["own j", "capture"], "left to the shortcut, after the owner");
});

test("a keydown without a key (a browser's autofill) in a field is left alone", () => {
  const ran: string[] = [];
  register(ran, "capture", commandOn("test-capture", CTRL_J));
  const field = add("input", { type: "text" });
  // A listener's exception doesn't leave dispatchEvent: the window reports it.
  const errors: unknown[] = [];
  const onError = (event: ErrorEvent) => { errors.push(event.error); };
  window.addEventListener("error", onError);
  try {
    field.dispatchEvent(new window.Event("keydown", { bubbles: true, cancelable: true }));
  } finally {
    window.removeEventListener("error", onError);
  }
  assert.deepEqual(errors, [], "no listener threw");
  assert.deepEqual(ran, []);
});
