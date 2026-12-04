import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// What goes away when the person turns from an Artifact's surfaces to its page (a press there, an
// Esc there) is decided in one place each, so a new surface can't quietly skip it:
// - a comment card, box or bar is on the dismissal layer (useDismissable, its policy a registered
//   ARTIFACT_DISMISS_SURFACES entry: the `surface` type takes nothing else; artifactDismissSurfaces.test.ts
//   pins each entry's behaviour);
// - any other non-modal popover closes on what the page reports (useCloseOnExternalLeave).
// The page is another document, so a surface's own outside-press listener never hears it. This scan
// catches a Popover that is on neither, and a hand-rolled press, click, focus or blur listener in
// the app (the layer's own aside).

const SRC = path.resolve(__dirname, "../src");
const APP = path.join(SRC, "apps/artifacts");
/** Core's surfaces on the Artifacts' dismissal layer (through the app's index). */
const CORE_ON_LAYER = ["components/message/AttachmentCommentMargin.tsx"];

const POPOVER = /<Popover\b/g;
const HOOK = /\buseCloseOnExternalLeave\(/g;
const count = (source: string, pattern: RegExp) => source.match(pattern)?.length ?? 0;
/** Files whose Popover is the dismissal layer's, not the hook's (state each reason). */
const POPOVER_ON_LAYER = new Map<string, string>([
  ["ArtifactCardShell.tsx", "the comment cards' shell: each card that draws it is on the dismissal layer (useDismissable in BubbleShell, SelectionBox, DraftView)"],
  ["ArtifactSelectionComposer.tsx", "the composer's marker while its selection is out of view: it stays through every press (keepMarker), and the composer it stands for is on the layer (useDismissable)"],
]);

const LISTENER = /\.addEventListener\(\s*["'](?:mousedown|pointerdown|pointerup|click|focusin|focusout|blur|touchstart)["']/;
/** Files whose listener is the rule itself, or no dismissal (state each reason). */
const LISTENER_ALLOWED = new Map<string, string>([
  ["apps/artifacts/useArtifactDismiss.ts", "the dismissal layer's own click in Raft's document"],
  ["apps/artifacts/useThreadResolution.ts", "ends the focus hold after a resolve's Undo on the person's own press; dismisses nothing"],
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
  }
  return out;
}

const relToSrc = (file: string) => path.relative(SRC, file).split(path.sep).join("/");

test("every Popover in the Artifacts app closes on a press in the page, through the layer or useCloseOnExternalLeave", () => {
  const offenders: string[] = [];
  const seen: string[] = [];
  for (const file of walk(APP)) {
    const source = readFileSync(file, "utf8");
    const popovers = count(source, POPOVER);
    if (popovers === 0) continue;
    const name = path.relative(APP, file).split(path.sep).join("/");
    seen.push(name);
    if (POPOVER_ON_LAYER.has(name)) continue;
    // Counted, so a second Popover beside one that has the hook needs its own.
    const hooks = count(source, HOOK);
    if (hooks < popovers) offenders.push(`${name}: ${popovers} Popover, ${hooks} useCloseOnExternalLeave`);
  }
  assert.deepEqual(offenders, [], `a Popover with no rule for a press in the Artifact's page (call useCloseOnExternalLeave(open, close) for each, or put the surface on the dismissal layer with a registered ARTIFACT_DISMISS_SURFACES entry and list its file in POPOVER_ON_LAYER):\n  ${offenders.join("\n  ")}`);
  // The scan finds them (a renamed component doesn't make it pass on nothing): the details, who is
  // here, who can see it, Discard All's confirm, Share, and the layer's two.
  assert.ok(seen.length >= 7, `expected the app's popovers, found ${seen.length}`);
  for (const name of POPOVER_ON_LAYER.keys()) assert.ok(seen.includes(name), `POPOVER_ON_LAYER entry is stale: ${name}`);
});

test("no surface of the Artifacts app hand-rolls its own press, focus or blur dismissal", () => {
  const offenders: string[] = [];
  const seen: string[] = [];
  for (const file of [...walk(APP), ...CORE_ON_LAYER.map((rel) => path.join(SRC, rel))]) {
    const source = readFileSync(file, "utf8");
    if (!LISTENER.test(source)) continue;
    const rel = relToSrc(file);
    seen.push(rel);
    if (!LISTENER_ALLOWED.has(rel)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `a press, click, focus or blur listener outside the dismissal layer (use useDismissable with a registered surface, or useCloseOnExternalLeave; list it in LISTENER_ALLOWED only if it dismisses nothing):\n  ${offenders.join("\n  ")}`);
  for (const rel of LISTENER_ALLOWED.keys()) assert.ok(seen.includes(rel), `LISTENER_ALLOWED entry is stale: ${rel}`);
});
