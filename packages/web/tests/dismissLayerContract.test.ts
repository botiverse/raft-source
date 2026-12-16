import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Every surface that closes on an outside press must declare itself with the
// dismiss-layer marker (src/components/ui/dismissLayer.ts), so hosts that own
// native chrome — the desktop shell's draggable title bar — can tell a layer is
// open. This scan catches the hand-rolled pattern (a document / window
// mousedown or pointerdown listener) landing in a file that declares nothing.
// It proves presence, not placement; behaviour tests cover the real elements.
//
// The receiver is any document or window, not only the globals: the right one
// for a surface that may be drawn in an object window is its own (`doc`,
// `view`, `ownerDocument`, `ownerWindow`, `defaultView`, `…Doc`, `…Window`,
// what `docOf(…)` / `viewOf(…)` return, a cast or a non-null assertion of
// one), and moving a listener there must not take it out of the scan. A focus
// moving outside (`focusin`) closes some surfaces too. Not scanned: `click`
// and `touchstart` (link routing and tap bookkeeping, mostly; the one
// click-outside dismissal, the Artifacts layer's, is artifactDismissGuard's).

const SRC = path.resolve(__dirname, "../src");
const OUTSIDE_PRESS = /(?:\b(?:document|window|globalThis|doc|view|win|ownerDocument|ownerWindow|defaultView)|[a-z]\w*(?:Doc|Document|Window|Win|View)|\b(?:docOf|viewOf)\([^()]*\)|\bas (?:Document|Window)\))!?\??\.addEventListener\(\s*["'](?:mousedown|pointerdown|focusin)["']/;
// Files whose listener is NOT an outside-press dismissal (state each reason).
const NOT_A_LAYER = new Map<string, string>([
  ["store/messageStore.ts", "auto-read tab claim on user activity"],
  ["features/shortcuts/dispatcher.ts", "the shortcut registry's last press / focus, so a key on <body> goes to the scope last used (what ChatPanel's, the thread's and an Artifact's ⌘F tracked before); dismisses nothing"],
  ["features/keyboard-shortcuts/useShortcutEditor.ts", "a press outside the shortcuts panel's row being changed cancels its recording; the row is part of the docked panel, not a popup layer"],
  ["hooks/useRowSwipe.ts", "disarms the swallowed click on the next press; dismisses nothing (the open swipe row's close is ThreadsInbox's, marked with dismissLayerProps)"],
  ["utils/sidebarDndE2eProbe.tsx", "E2E-only pointer event recording; never dismisses a layer"],
  ["components/message/useMessageTouchTaps.ts", "swallows the click of the touch that closed a quick-reaction bar and ignores that touch in message rows; dismisses nothing (the bar's close is MessageItem's)"],
  ["features/sidebar/hooks/useSidebarSync.ts", "the Sidebar's leftover user-menu close: nothing sets showUserMenu (the account menu is the LeftRail's), so no layer opens; the Sidebar's own menus render DismissBackdrop (features/sidebar/menus)"],
  ["components/task/ChannelSideArea.tsx", "tracks which side section holds the focus, so the cover's tabs keep it when they move the section; dismisses nothing"],
  ["features/composer/useComposerActiveFormats.ts", "follows focus to the composer field whose formats the bar shows pressed; dismisses nothing"],
  ["features/composer/useComposerVoiceDictation.ts", "prewarms the idle Raft dictation WebSocket when an editable composer gains focus for returning dictation users; dismisses nothing"],
  ["components/layout/paneFocus.ts", "tracks which pane holds the focus for the shell; dismisses nothing"],
  ["workspace/shell/shellDrag.tsx", "a press on an object in a message arms its drag into the panes (the stand-in's sensor), and the next press lets go of the click guard after a drag; dismisses nothing"],
  ["workspace/shell/keepFocus.ts", "remembers the element last focused in each workspace tabs pane, so the focus stays with it when panes merge; dismisses nothing"],
  ["workspace/shell/WorkspaceShell.tsx", "tracks which workspace tabs pane is focused (a press or focus outside every pane leaves none focused); dismisses nothing"],
  ["components/message/ForwardComposerMobile.tsx", "re-measures the visual viewport when the focus moves (the phone keyboard); dismisses nothing"],
  ["components/ui/narrowSheet.ts", "re-measures the visual viewport when the focus moves (the phone keyboard); dismisses nothing"],
  ["utils/visualViewport.ts", "re-measures the visual viewport when the focus moves; dismisses nothing"],
  ["apps/artifacts/useThreadResolution.ts", "ends the focus hold after a resolve's Undo on the person's own press; dismisses nothing"],
  ["features/search/searchComposerHandoff.ts", "a press after search hands off to a composer keeps the focus where the person put it; dismisses nothing"],
  ["hooks/useKeyboardJumpFocus.ts", "records when the last press was, to tell a keyboard jump from a pointer one; dismisses nothing"],
  ["hooks/useFocusRestore.ts", "a press before the focus is restored cancels the restore; dismisses nothing"],
  ["utils/focusRequest.ts", "a press or focus move of the person's own cancels a pending focus request; dismisses nothing"],
  ["store/autoReadActivity.ts", "notes user activity for auto-read; dismisses nothing"],
  ["features/webPreview/useNativeViewPlaceholder.ts", "a press in a built-in browser page's place while only toasts cover it closes those toasts (#proj-workspace:#496); toasts are not a dismiss layer (no popup opens, the shell's title bar needs no hold)"],
]);
// Files that hold a surface's outside press for a component in another file, which carries the marker on the
// surface itself: the scan checks that file instead.
const MARKED_IN = new Map<string, string>([
  ["components/message/useReactionBarPressOutside.ts", "components/message/MessageItem.tsx"],
]);
// A file satisfies the contract by spreading the marker itself or by rendering
// a shared component that carries it.
const CARRIERS = [/dismissLayerProps/, /<SelectionPopover\b/, /<DismissBackdrop\b/, /<Lightbox\b/];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(tsx?|jsx?)$/.test(name) && !/\.test\./.test(name)) out.push(full);
  }
  return out;
}

test("every outside-press dismissal lives in a file that declares the dismiss-layer marker", () => {
  const offenders: string[] = [];
  const seen: string[] = [];
  for (const file of walk(SRC)) {
    const source = readFileSync(file, "utf8");
    if (!OUTSIDE_PRESS.test(source)) continue;
    const rel = path.relative(SRC, file).split(path.sep).join("/");
    seen.push(rel);
    if (NOT_A_LAYER.has(rel)) continue;
    const markedIn = MARKED_IN.get(rel);
    if (CARRIERS.some((re) => re.test(markedIn ? readFileSync(path.join(SRC, markedIn), "utf8") : source))) continue;
    offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `outside-press listeners without a dismiss-layer marker (mark the popup element with dismissLayerProps, or list the file in NOT_A_LAYER with its reason):\n  ${offenders.join("\n  ")}`);
  // Allowlist hygiene: an entry that no longer has a listener is stale.
  for (const rel of [...NOT_A_LAYER.keys(), ...MARKED_IN.keys()]) assert.ok(seen.includes(rel), `entry is stale (no outside-press listener any more): ${rel}`);
});

test("the scan hears a listener on any window's document, not only the globals", () => {
  const caught = [
    'document.addEventListener("pointerdown", close, true)',
    'window.addEventListener("mousedown", close)',
    'doc.addEventListener("pointerdown", close, true)',
    'view?.addEventListener("pointerdown", close)',
    'panel.ownerDocument.addEventListener("pointerdown", close)',
    'node.ownerDocument.defaultView?.addEventListener("pointerdown", close)',
    'ownerWindow.addEventListener("pointerdown", close)',
    'frameDoc.addEventListener("mousedown", close)',
    'hostWindow.addEventListener("pointerdown", close)',
    'document.addEventListener("focusin", close)',
    'docOf(popup).addEventListener("pointerdown", close, true)',
    'viewOf(doc).addEventListener("pointerdown", close)',
    'popup.ownerDocument!.addEventListener("pointerdown", close)',
    '(target as Document).addEventListener("mousedown", close)',
    'globalThis.addEventListener("pointerdown", close)',
  ];
  const ignored = [
    'handle.addEventListener("pointerdown", drag)',
    'scroller.addEventListener("focusin", track)',
    'doc.addEventListener("keydown", close)',
    'doc.addEventListener("click", close)',
    'rowOf(item).addEventListener("pointerdown", drag)',
    'handle!.addEventListener("pointerdown", drag)',
  ];
  assert.deepEqual(caught.filter((line) => !OUTSIDE_PRESS.test(line)), []);
  assert.deepEqual(ignored.filter((line) => OUTSIDE_PRESS.test(line)), []);
});
