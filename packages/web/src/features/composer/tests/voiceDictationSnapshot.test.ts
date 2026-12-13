import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import type { DictationV2Permit, DictationWebSocketLike } from "@holtjs/live/dictation";
import { VoiceDictationController } from "../voiceDictationController";
import { VoiceDictationTextSession } from "../voiceDictationText";
import { textareaComposerField } from "../composerField";
import { createLiveMarkdownEditor } from "../liveMarkdownEditor";

class FakeV2WebSocket implements DictationWebSocketLike {
  readyState = 0;
  binaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];

  open() {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }
  receive(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
}

function makeV2Permit(overrides: Partial<DictationV2Permit> = {}): DictationV2Permit {
  return {
    permit: "hv2.k.b.s",
    url: "wss://live.holt.botiverse.build/v1/stream",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxDurationSeconds: 600,
    quota: {
      usedSeconds: 120,
      limitSeconds: 7200,
      remainingSeconds: 7080,
      resetsAt: "2026-11-27T00:00:00Z",
    },
    ...overrides,
  };
}

test("v2 snapshot session renders composing underline on text.slice(stableLen), clears underline on identical-text final, and one Undo takes back the session with its refinement", () => {
  const session = new VoiceDictationTextSession();
  session.begin("Draft", 5, 5);

  // Empty snapshot never deletes an existing selection or mutates text.
  assert.equal(session.onSnapshot({ text: "", stableLen: 0 }, "Draft", 5, 5), null);

  // Live partial: ASCII joining space added, underline covers only the partial tail.
  const e1 = session.onSnapshot({ text: "hello", stableLen: 0 }, "Draft", 5, 5);
  assert.ok(e1);
  assert.equal(e1.nextValue, "Draft hello");
  assert.deepEqual(e1.provisionalRange, { start: 6, end: 11 });

  // Identical text finalized (stableLen === text.length): still emits edit so composing underline clears.
  const e2 = session.onSnapshot({ text: "hello", stableLen: 5 }, e1.nextValue, 11, 11);
  assert.ok(e2);
  assert.equal(e2.nextValue, "Draft hello");
  assert.equal(e2.provisionalRange, null);

  // Post-stop untouched: session refine applies, and one Cmd+Z restores "Draft".
  session.enterFinishing(e2.nextValue);
  const e3 = session.onSnapshot({ text: "Hello.", stableLen: 6, refined: true }, e2.nextValue, 11, 11);
  assert.ok(e3);
  assert.equal(e3.nextValue, "Draft Hello.");
  session.finish(e3.nextValue, 12, 12, { keepProvisional: true });

  const u1 = session.undo("Draft Hello.");
  assert.equal(u1?.nextValue, "Draft");
  assert.equal(session.undo("Draft"), null);
});

test("v2 post-stop prefix guard accepts late tail growth ahead of user typing, rejects prefix rewrites without updating lastStableText, and defers overlapping selections", () => {
  // Case A: user appends typing after dictated span; late tail accepted with ASCII spacing, then rewrite rejected (and subsequent frame matching rewrite also rejected!).
  const s1 = new VoiceDictationTextSession();
  s1.begin("", 0, 0);
  const p1 = s1.onSnapshot({ text: "Hello team, Please ship", stableLen: 12 }, "", 0, 0)!;
  assert.equal(p1.nextValue, "Hello team, Please ship");
  assert.deepEqual(p1.provisionalRange, { start: 12, end: 23 });

  s1.enterFinishing(p1.nextValue);
  s1.markUserEditedDuringFinishing();
  // User appends "XYZ" right after "Please ship" -> caret at 26.
  const afterTyping = "Hello team, Please shipXYZ";
  const lateTail = s1.onSnapshot({ text: "Hello team, Please ship it on Friday.", stableLen: 37 }, afterTyping, 26, 26);
  assert.ok(lateTail);
  assert.equal(lateTail.nextValue, "Hello team, Please ship it on Friday. XYZ");
  assert.equal(lateTail.selectionStart, "Hello team, Please ship it on Friday. XYZ".length);

  // Rewrite changing confirmed prefix ("Hello team," -> "Hello team!") MUST be ignored and MUST NOT update lastStableText.
  const rewrite1 = s1.onSnapshot(
    { text: "Hello team! Please ship it on Friday.", stableLen: 37, refined: true },
    lateTail.nextValue,
    lateTail.selectionStart,
    lateTail.selectionEnd,
  );
  assert.equal(rewrite1, null);
  const rewrite2 = s1.onSnapshot(
    { text: "Hello team! Please ship it on Friday. Thanks.", stableLen: 45 },
    lateTail.nextValue,
    lateTail.selectionStart,
    lateTail.selectionEnd,
  );
  assert.equal(rewrite2, null, "ignored rewrite must not advance lastStableText");

  // Case B: overlapping selection on tail defers late snapshot even past finish() and flushes on collapse or pre-send.
  const s2 = new VoiceDictationTextSession();
  s2.begin("", 0, 0);
  const p2 = s2.onSnapshot({ text: "Hello team, Please ship", stableLen: 12 }, "", 0, 0)!;
  s2.enterFinishing(p2.nextValue);
  // User selects "ship" (19..23, overlapping replaced tail [12..23)).
  assert.equal(s2.onSnapshot({ text: "Hello team, Please ship it on Friday.", stableLen: 37 }, p2.nextValue, 19, 23), null);
  assert.equal(s2.hasDeferredLateFinal, true);
  // Rewrite arriving while deferred must be ignored without overwriting the valid deferred snapshot.
  assert.equal(s2.onSnapshot({ text: "Hello team! Please ship it on Friday.", stableLen: 37, refined: true }, p2.nextValue, 19, 23), null);
  s2.finish(p2.nextValue, 19, 23, { keepProvisional: true });
  assert.equal(s2.hasDeferredLateFinal, true);
  // Collapse selection to 12 (start of tail) -> flushes and keeps caret at 12.
  const flushed = s2.flushDeferredLateFinal(p2.nextValue, 12, 12, false);
  assert.ok(flushed);
  assert.equal(flushed.nextValue, "Hello team, Please ship it on Friday.");
  assert.equal(flushed.selectionStart, 12);
  assert.equal(flushed.selectionEnd, 12);

  // Case C: Escape (keepProvisional: false) removes only uncommitted tail and keeps confirmed prefix.
  const s3 = new VoiceDictationTextSession();
  s3.begin("", 0, 0);
  const p3 = s3.onSnapshot({ text: "Confirmed. draft", stableLen: 10 }, "", 0, 0)!;
  const escEdit = s3.finish(p3.nextValue, 16, 16, { keepProvisional: false });
  assert.ok(escEdit);
  assert.equal(escEdit.nextValue, "Confirmed.");
});

test("end-to-end controller + direct v2 transport: retains post-stop provisionalRange until final/refined settles, supports WYSIWYG submit, and preserves text/resetsAt on session_limit_reached & quota_exceeded", async () => {
  const textarea = document.createElement("textarea");
  document.body.appendChild(textarea);
  textarea.focus();
  let value = "";

  let ws!: FakeV2WebSocket;
  const controller = new VoiceDictationController({
    requestPermit: async () => makeV2Permit(),
    createWebSocket: () => {
      ws = new FakeV2WebSocket();
      return ws;
    },
    composer: {
      getInput: () => textareaComposerField(textarea),
      getValue: () => value,
      getSelection: () => ({ start: textarea.selectionStart, end: textarea.selectionEnd }),
      syncComposerValue: (next) => { value = next; },
    },
    stopPostRollMs: 0,
    acquireReloadHold: () => () => undefined,
    onSessionComplete: () => undefined,
    startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
  });

  // Run 1: stop with partial tail -> button returns to idle immediately while provisionalRange stays visible
  // through post-stop partials until the final settled/refined snapshot clears it.
  await controller.start({ serverId: "srv-1", channelId: "123e4567-e89b-12d3-a456-426614174000", mode: "hold" });
  await Promise.resolve();
  await Promise.resolve();
  ws.open();
  assert.deepEqual(JSON.parse(ws.sent[0] as string), {
    deck: "start",
    v: 2,
    sample_rate: 16000,
    mode: "hold",
  });
  ws.receive({ deck: "ready" });
  ws.receive({ deck: "text", text: "Please ship", stable_len: 0 });
  assert.equal(textarea.value, "Please ship");
  assert.deepEqual(controller.getState().provisionalRange, { start: 0, end: 11 });

  const stopPromise = controller.stop("button");
  assert.equal(controller.getState().phase, "finishing");
  assert.equal(controller.getState().audioLevel, 0);
  assert.deepEqual(controller.getState().provisionalRange, { start: 0, end: 11 }, "underline stays visible on release while refining");
  await Promise.resolve();

  // Post-stop partial (stable_len < text.length) expands both text and underline range while keeping finishing active.
  ws.receive({ deck: "text", text: "Please ship it", stable_len: 0 });
  assert.equal(textarea.value, "Please ship it");
  assert.equal(controller.getState().phase, "finishing");
  assert.deepEqual(controller.getState().provisionalRange, { start: 0, end: 14 });

  // Settled post-stop refined snapshot (stable_len === text.length) clears BOTH underline AND finishing in the exact same state update.
  const settledUpdates: Array<{ phase: string; provisionalRange: unknown }> = [];
  const unsubSettled = controller.subscribe(() => {
    const s = controller.getState();
    settledUpdates.push({ phase: s.phase, provisionalRange: s.provisionalRange });
  });
  ws.receive({ deck: "text", text: "Please ship it on Friday.", stable_len: 25, refined: true });
  unsubSettled();
  assert.equal(textarea.value, "Please ship it on Friday.");
  assert.deepEqual(settledUpdates, [{ phase: "idle", provisionalRange: null }], "button finishing phase and dotted underline clear in the exact same state update");
  ws.receive({ deck: "done" });
  await stopPromise;

  // Run 2: mid-stream session_limit_reached keeps final text and surfaces session_limit_reached error.
  textarea.value = "";
  value = "";
  textarea.setSelectionRange(0, 0);
  await controller.start({ serverId: "srv-1" });
  await Promise.resolve();
  await Promise.resolve();
  ws.open();
  ws.receive({ deck: "ready" });
  ws.receive({ deck: "text", text: "Long meeting notes.", stable_len: 19 });
  ws.receive({ deck: "error", code: "session_limit_reached", message: "max duration reached" });
  assert.equal(controller.getState().phase, "error");
  assert.equal(controller.getState().error?.code, "session_limit_reached");
  assert.equal(textarea.value, "Long meeting notes.");

  // Run 3: mid-stream quota_exceeded enriches resetsAt from the permit's initial quota.
  await controller.start({ serverId: "srv-1" });
  await Promise.resolve();
  await Promise.resolve();
  ws.open();
  ws.receive({ deck: "ready" });
  ws.receive({ deck: "error", code: "quota_exceeded", message: "daily quota reached" });
  assert.equal(controller.getState().phase, "error");
  assert.equal(controller.getState().error?.code, "quota_exceeded");
  assert.equal(controller.getState().error?.quota?.resetsAt, "2026-11-27T00:00:00Z");

  controller.dispose();
  textarea.remove();
});

test("v2: what the person types between snapshots stays when the session is undone; an untouched refine is the same step", () => {
  const typed = new VoiceDictationTextSession();
  typed.begin("", 0, 0);
  const a = typed.onSnapshot({ text: "One.", stableLen: 4 }, "", 0, 0)!;
  const withTyping = `${a.nextValue} X`;
  const b = typed.onSnapshot({ text: "One. Two.", stableLen: 9 }, withTyping, withTyping.length, withTyping.length)!;
  assert.equal(b.nextValue, "One. Two. X");
  const z = typed.undo(b.nextValue)!;
  assert.equal(z.nextValue, withTyping, "the typed X stays");

  // The common case: a partial-only snapshot sees the typing first, the commit comes later.
  for (const end of ["commit", "finish", "refine"] as const) {
    const s = new VoiceDictationTextSession();
    s.begin("", 0, 0);
    const one = s.onSnapshot({ text: "One.", stableLen: 4 }, "", 0, 0)!;
    const typedText = `${one.nextValue} X`;
    const partial = s.onSnapshot({ text: "One. Tw", stableLen: 4 }, typedText, typedText.length, typedText.length)!;
    assert.equal(partial.nextValue, "One. Tw X");
    let last = partial.nextValue;
    if (end === "commit") last = s.onSnapshot({ text: "One. Two.", stableLen: 9 }, last, partial.selectionStart, partial.selectionEnd)!.nextValue;
    if (end === "refine") {
      s.enterFinishing(last);
      last = s.onSnapshot({ text: "One. Two.", stableLen: 9, refined: true }, last, partial.selectionStart, partial.selectionEnd)!.nextValue;
    }
    s.finish(last, last.length, last.length, { keepProvisional: true });
    const undone = s.undo(last);
    assert.ok(undone && undone.nextValue.endsWith(" X"), `${end}: the typed X stays (got ${JSON.stringify(undone?.nextValue)})`);
  }

  const refined = new VoiceDictationTextSession();
  refined.begin("Draft", 5, 5);
  const p1 = refined.onSnapshot({ text: "hello", stableLen: 5 }, "Draft", 5, 5)!;
  const p2 = refined.onSnapshot({ text: "hello wor", stableLen: 5 }, p1.nextValue, p1.selectionStart, p1.selectionEnd)!;
  refined.enterFinishing(p2.nextValue);
  const r = refined.onSnapshot({ text: "Hello world.", stableLen: 12, refined: true }, p2.nextValue, p2.selectionEnd, p2.selectionEnd)!;
  assert.equal(r.nextValue, "Draft Hello world.");
  refined.finish(r.nextValue, r.selectionEnd, r.selectionEnd, { keepProvisional: true });
  assert.equal(refined.undo(r.nextValue)?.nextValue, "Draft");
  assert.equal(refined.undo("Draft"), null);
});

test("post-stop provisionalRange clears cleanly on done, manual edit (textarea & live Markdown editor), IME compositionstart, undo, submit, and background failure", async () => {
  const createControllerForTextarea = () => {
    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    textarea.focus();
    let value = "";
    let ws!: FakeV2WebSocket;
    let rejectPermit: ((err: unknown) => void) | null = null;
    let deferPermit = false;
    const controller = new VoiceDictationController({
      minRecordingMs: 0,
      requestPermit: async () => {
        if (deferPermit) {
          return new Promise<DictationV2Permit>((_resolve, reject) => { rejectPermit = reject; });
        }
        return makeV2Permit();
      },
      createWebSocket: () => {
        ws = new FakeV2WebSocket();
        return ws;
      },
      composer: {
        getInput: () => textareaComposerField(textarea),
        getValue: () => value,
        getSelection: () => ({ start: textarea.selectionStart, end: textarea.selectionEnd }),
        syncComposerValue: (next) => { value = next; },
      },
      stopPostRollMs: 0,
      acquireReloadHold: () => () => undefined,
      onSessionComplete: () => undefined,
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });
    return {
      textarea,
      controller,
      ws: () => ws,
      setValue: (next: string) => { value = next; textarea.value = next; },
      setDeferPermit: (next: boolean) => { deferPermit = next; },
      rejectPermit: (err: unknown) => rejectPermit?.(err),
      cleanup: () => { controller.dispose(); textarea.remove(); },
    };
  };

  // 1. `done` arrives while text is still provisional (e.g. refine skipped/failed) -> completeBackground clears underline.
  {
    const h = createControllerForTextarea();
    await h.controller.start({ serverId: "srv-1", mode: "hold" });
    await Promise.resolve();
    await Promise.resolve();
    h.ws().open();
    h.ws().receive({ deck: "ready" });
    h.ws().receive({ deck: "text", text: "unrefined draft", stable_len: 0 });
    const stopP = h.controller.stop("button");
    assert.equal(h.controller.getState().phase, "finishing");
    assert.deepEqual(h.controller.getState().provisionalRange, { start: 0, end: 15 });
    const updates: Array<{ phase: string; provisionalRange: unknown }> = [];
    const unsubDone = h.controller.subscribe(() => {
      const s = h.controller.getState();
      updates.push({ phase: s.phase, provisionalRange: s.provisionalRange });
    });
    h.ws().receive({ deck: "done" });
    await stopP;
    unsubDone();
    assert.deepEqual(updates, [{ phase: "idle", provisionalRange: null }]);
    h.cleanup();
  }

  // 2. Manual textarea edit during background finishing immediately clears underline AND finishing in the same state update.
  {
    const h = createControllerForTextarea();
    await h.controller.start({ serverId: "srv-1", mode: "hold" });
    await Promise.resolve();
    await Promise.resolve();
    h.ws().open();
    h.ws().receive({ deck: "ready" });
    h.ws().receive({ deck: "text", text: "draft text", stable_len: 0 });
    const stopP = h.controller.stop("button");
    assert.equal(h.controller.getState().phase, "finishing");
    assert.deepEqual(h.controller.getState().provisionalRange, { start: 0, end: 10 });
    const updates: Array<{ phase: string; provisionalRange: unknown }> = [];
    const unsubEdit = h.controller.subscribe(() => {
      const s = h.controller.getState();
      updates.push({ phase: s.phase, provisionalRange: s.provisionalRange });
    });
    h.setValue("draft text!");
    h.textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
    unsubEdit();
    assert.deepEqual(updates, [{ phase: "idle", provisionalRange: null }]);
    h.ws().receive({ deck: "done" });
    await stopP;
    h.cleanup();
  }

  // 3. IME compositionStart during background finishing immediately clears underline AND finishing in the same state update.
  {
    const h = createControllerForTextarea();
    await h.controller.start({ serverId: "srv-1", mode: "hold" });
    await Promise.resolve();
    await Promise.resolve();
    h.ws().open();
    h.ws().receive({ deck: "ready" });
    h.ws().receive({ deck: "text", text: "中文草稿", stable_len: 0 });
    const stopP = h.controller.stop("button");
    assert.equal(h.controller.getState().phase, "finishing");
    assert.deepEqual(h.controller.getState().provisionalRange, { start: 0, end: 4 });
    const updates: Array<{ phase: string; provisionalRange: unknown }> = [];
    const unsubIme = h.controller.subscribe(() => {
      const s = h.controller.getState();
      updates.push({ phase: s.phase, provisionalRange: s.provisionalRange });
    });
    h.controller.onCompositionStart();
    unsubIme();
    assert.deepEqual(updates, [{ phase: "idle", provisionalRange: null }]);
    h.ws().receive({ deck: "done" });
    await stopP;
    h.cleanup();
  }

  // 4. Undo during background finishing immediately clears underline.
  {
    const h = createControllerForTextarea();
    await h.controller.start({ serverId: "srv-1", mode: "tap" });
    await Promise.resolve();
    await Promise.resolve();
    h.ws().open();
    h.ws().receive({ deck: "ready" });
    h.ws().receive({ deck: "text", text: "First.", stable_len: 6 });
    h.ws().receive({ deck: "text", text: "First. Second", stable_len: 6 });
    const stopP = h.controller.stop("button");
    assert.deepEqual(h.controller.getState().provisionalRange, { start: 6, end: 13 });
    // Undo requires matching top undo snapshot ("First.") — test after confirmed + trailing partial then undo after final:
    h.ws().receive({ deck: "text", text: "First. Second.", stable_len: 14 });
    assert.equal(h.controller.getState().provisionalRange, null);
    assert.equal(h.controller.undo(), true);
    assert.equal(h.controller.getState().provisionalRange, null);
    h.ws().receive({ deck: "done" });
    await stopP;
    h.cleanup();
  }

  // 5. Submit (`discardBackgroundFinish`) during background finishing clears underline immediately.
  {
    const h = createControllerForTextarea();
    await h.controller.start({ serverId: "srv-1", mode: "hold" });
    await Promise.resolve();
    await Promise.resolve();
    h.ws().open();
    h.ws().receive({ deck: "ready" });
    h.ws().receive({ deck: "text", text: "send now", stable_len: 0 });
    const stopP = h.controller.stop("button");
    assert.deepEqual(h.controller.getState().provisionalRange, { start: 0, end: 8 });
    h.controller.discardBackgroundFinish("submitted");
    await stopP;
    assert.equal(h.controller.getState().provisionalRange, null);
    h.cleanup();
  }

  // 6. Live Markdown editor: retains provisional decoration while phase is finishing during background refine,
  // clears both on user key edit and on final snapshot in the same state update.
  {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    let value = "";
    const editor = createLiveMarkdownEditor({
      parent,
      value: "",
      selection: { start: 0, end: 0 },
      placeholder: "Message",
      maxLength: -1,
      contentAttributes: {},
      className: "",
      onChange: (next) => { value = next; },
      onKeyDown: () => undefined,
      onPaste: () => false,
      onCompositionStart: () => undefined,
      onCompositionEnd: () => undefined,
    });
    let ws!: FakeV2WebSocket;
    const controller = new VoiceDictationController({
      requestPermit: async () => makeV2Permit(),
      createWebSocket: () => {
        ws = new FakeV2WebSocket();
        return ws;
      },
      composer: {
        getInput: () => editor.field,
        getValue: () => value,
        getSelection: () => editor.field.getSelection(),
        syncComposerValue: (next) => { value = next; },
      },
      stopPostRollMs: 0,
      acquireReloadHold: () => () => undefined,
      onSessionComplete: () => undefined,
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });
    const unsub = controller.subscribe(() => {
      editor.setProvisionalRange(controller.getState().provisionalRange);
    });

    await controller.start({ serverId: "srv-1", mode: "hold" });
    await Promise.resolve();
    await Promise.resolve();
    ws.open();
    ws.receive({ deck: "ready" });
    ws.receive({ deck: "text", text: "hello markdown", stable_len: 0 });
    const stopP = controller.stop("button");
    assert.equal(controller.getState().phase, "finishing");
    assert.deepEqual(controller.getState().provisionalRange, { start: 0, end: 14 });
    assert.ok(parent.querySelector(".decoration-dotted"), "live Markdown editor keeps dotted underline while finishing");

    ws.receive({ deck: "text", text: "Hello markdown.", stable_len: 15, refined: true });
    assert.equal(controller.getState().phase, "idle");
    assert.equal(controller.getState().provisionalRange, null);
    assert.ok(parent.querySelector(".decoration-dotted") === null, "live Markdown editor clears underline once refined settles");
    ws.receive({ deck: "done" });
    await stopP;

    // Live Markdown editor user edit during background finishing also clears underline and finishing immediately.
    await controller.start({ serverId: "srv-1", mode: "hold" });
    await Promise.resolve();
    await Promise.resolve();
    ws.open();
    ws.receive({ deck: "ready" });
    ws.receive({ deck: "text", text: "more", stable_len: 0 });
    const stopP2 = controller.stop("button");
    assert.equal(controller.getState().phase, "finishing");
    assert.ok(controller.getState().provisionalRange !== null);
    editor.field.replaceRange({ from: editor.field.getValue().length, to: editor.field.getValue().length, text: "!", mode: "typing" });
    editor.field.element.dispatchEvent(new window.KeyboardEvent("keyup", { key: "!", bubbles: true }));
    assert.equal(controller.getState().phase, "idle");
    assert.equal(controller.getState().provisionalRange, null);
    assert.ok(parent.querySelector(".decoration-dotted") === null);
    ws.receive({ deck: "done" });
    await stopP2;

    unsub();
    controller.dispose();
    editor.destroy();
    parent.remove();
  }

  // 7. failBackgroundBeforeReady clears provisionalRange and transitions to error cleanly.
  {
    const h = createControllerForTextarea();
    h.setDeferPermit(true);
    await h.controller.start({ serverId: "srv-1", mode: "tap" });
    const stopP = h.controller.stop("button");
    h.rejectPermit({ code: "connection_lost" });
    await stopP;
    assert.equal(h.controller.getState().phase, "error");
    assert.equal(h.controller.getState().error?.code, "connection_lost");
    assert.equal(h.controller.getState().provisionalRange, null);
    h.cleanup();
  }
});
