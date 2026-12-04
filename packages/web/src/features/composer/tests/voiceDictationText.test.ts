import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import {
  applyDictationEditToField,
  VoiceDictationTextSession,
} from "../voiceDictationText";
import { textareaComposerField } from "../composerField";

test("silent start + stop never wipes an existing text selection", () => {
  const session = new VoiceDictationTextSession();
  session.begin("Hello world", 6, 11);
  assert.equal(session.onPartial("", "Hello world", 6, 11), null);
  assert.equal(session.onFinal("", "Hello world", 6, 11), null);
  assert.equal(session.finish("Hello world", 6, 11), null);
  assert.equal(session.canUndo, false);
});

test("replaces initial selection on first partial, updates in place, and commits one Undo step on final", () => {
  const session = new VoiceDictationTextSession();
  session.begin("Hello world!", 6, 11);

  const p1 = session.onPartial("Raft", "Hello world!", 6, 11);
  assert.ok(p1);
  assert.equal(p1.nextValue, "Hello Raft!");
  assert.deepEqual(p1.provisionalRange, { start: 6, end: 10 });
  assert.equal(p1.preferNativeUndo, false);

  const p2 = session.onPartial("Raft Desktop", p1.nextValue, p1.selectionStart, p1.selectionEnd);
  assert.ok(p2);
  assert.equal(p2.nextValue, "Hello Raft Desktop!");
  assert.deepEqual(p2.provisionalRange, { start: 6, end: 18 });

  const fin = session.onFinal("Raft Desktop", p2.nextValue, p2.selectionStart, p2.selectionEnd);
  assert.ok(fin);
  assert.equal(fin.nextValue, "Hello Raft Desktop!");
  assert.equal(fin.provisionalRange, null);
  assert.equal(fin.selectionStart, 18);

  // One Cmd+Z reverts the entire spoken phrase back to the pre-dictation selection.
  const undone = session.undo(fin.nextValue);
  assert.ok(undone);
  assert.equal(undone.nextValue, "Hello world!");
  assert.equal(undone.selectionStart, 6);
  assert.equal(undone.selectionEnd, 11);
  assert.equal(session.undo("Hello world!"), null);
});

test("a session with a pause between utterances is one Undo step; the session before it is another", () => {
  const session = new VoiceDictationTextSession();
  session.begin("Before. ", 8, 8);
  const a = session.onFinal("Earlier.", "Before. ", 8, 8, 1)!;
  session.finish(a.nextValue, a.selectionStart, a.selectionEnd);

  session.begin(a.nextValue, a.selectionStart, a.selectionEnd);
  const p1 = session.onPartial("Hello", a.nextValue, a.selectionStart, a.selectionEnd)!;
  const f1 = session.onFinal("Hello team.", p1.nextValue, p1.selectionStart, p1.selectionEnd, 1)!;
  // The pause: the next utterance starts with partials of its own.
  const p2 = session.onPartial("Please", f1.nextValue, f1.selectionStart, f1.selectionEnd)!;
  const f2 = session.onFinal("Please review.", p2.nextValue, p2.selectionStart, p2.selectionEnd, 2)!;
  const p3 = session.onPartial("Thanks", f2.nextValue, f2.selectionStart, f2.selectionEnd)!;
  session.finish(p3.nextValue, p3.selectionStart, p3.selectionEnd, { keepProvisional: true });
  assert.equal(p3.nextValue, "Before. Earlier. Hello team. Please review. Thanks");

  const z1 = session.undo(p3.nextValue)!;
  assert.equal(z1.nextValue, "Before. Earlier.");
  assert.deepEqual([z1.selectionStart, z1.selectionEnd], [16, 16]);
  const z2 = session.undo(z1.nextValue)!;
  assert.equal(z2.nextValue, "Before. ");
  assert.equal(session.undo(z2.nextValue), null);
});

test("what the person types between two utterances is not taken back with the session", () => {
  const session = new VoiceDictationTextSession();
  session.begin("", 0, 0);
  const f1 = session.onFinal("One.", "", 0, 0, 1)!;
  const typed = `${f1.nextValue} typed`;
  const f2 = session.onFinal("Two.", typed, typed.length, typed.length, 2)!;
  assert.equal(f2.nextValue, "One. typed Two.");
  session.finish(f2.nextValue, f2.selectionStart, f2.selectionEnd);

  const z1 = session.undo(f2.nextValue)!;
  assert.equal(z1.nextValue, typed, "the write after the typing is its own step");
  assert.equal(session.undo(z1.nextValue), null, "the typing is the field's own Undo's to take back, not dictation's");
});

test("Cmd+Z while still dictating takes back the session so far; what is said after it is a new step", () => {
  const session = new VoiceDictationTextSession();
  session.begin("Hi ", 3, 3);
  const f1 = session.onFinal("one.", "Hi ", 3, 3, 1)!;
  const f2 = session.onFinal("two.", f1.nextValue, f1.selectionStart, f1.selectionEnd, 2)!;
  const z1 = session.undo(f2.nextValue)!;
  assert.equal(z1.nextValue, "Hi ");
  const f3 = session.onFinal("three.", z1.nextValue, z1.selectionStart, z1.selectionEnd, 3)!;
  assert.equal(f3.nextValue, "Hi three.");
  session.finish(f3.nextValue, f3.selectionStart, f3.selectionEnd);
  const z2 = session.undo(f3.nextValue)!;
  assert.equal(z2.nextValue, "Hi ");
  assert.equal(session.undo(z2.nextValue), null);
});

test("smart joining adds a single space between adjacent ASCII words but never between CJK characters", () => {
  const session = new VoiceDictationTextSession();
  session.begin("hello", 5, 5);
  const f1 = session.onFinal("world", "hello", 5, 5);
  assert.equal(f1?.nextValue, "hello world");
  assert.equal(f1?.preferNativeUndo, true);

  const f2 = session.onFinal("again", f1!.nextValue, f1!.selectionStart, f1!.selectionEnd);
  assert.equal(f2?.nextValue, "hello world again");

  const cjk = new VoiceDictationTextSession();
  cjk.begin("你好", 2, 2);
  const c1 = cjk.onFinal("世界", "你好", 2, 2);
  assert.equal(c1?.nextValue, "你好世界");
});

test("CJK IME composition buffers incoming partial/final frames and flushes at the post-IME caret", () => {
  const session = new VoiceDictationTextSession();
  session.begin("前文", 2, 2);

  session.onCompositionStart();
  assert.equal(session.onPartial("听写中", "前文", 2, 2), null);
  assert.equal(session.onFinal("第一句", "前文", 2, 2), null);
  assert.equal(session.onPartial("第二", "前文", 2, 2), null);

  // User finishes typing "手打" via IME before a trailing suffix; caret is at offset 4.
  const flushed = session.onCompositionEnd("前文手打后缀", 4, 4);
  assert.ok(flushed);
  assert.equal(flushed.nextValue, "前文手打第一句第二后缀");
  assert.equal(flushed.replaceStart, 4);
  assert.equal(flushed.replaceEnd, 4);
  assert.equal(flushed.insertedText, "第一句第二");
  assert.deepEqual(flushed.provisionalRange, { start: 7, end: 9 });
});

test("manual edit or caret move mid-dictation never gets clobbered by subsequent partial/final frames", () => {
  const session = new VoiceDictationTextSession();
  session.begin("start ", 6, 6);

  const p1 = session.onPartial("alpha", "start ", 6, 6);
  assert.equal(p1?.nextValue, "start alpha");

  // User manually edits the box and places the caret at the beginning.
  const userEdited = "MANUAL start alpha";
  const f1 = session.onFinal("beta", userEdited, 0, 0);
  assert.ok(f1);
  assert.equal(f1.nextValue, "betaMANUAL start alpha");
  assert.equal(f1.selectionStart, 4);
});

test("finish keeps trailing partial by default (with Undo) and reverts it on cancel (keepProvisional=false)", () => {
  const keep = new VoiceDictationTextSession();
  keep.begin("Note: ", 6, 6);
  const p = keep.onPartial("drafting", "Note: ", 6, 6);
  assert.equal(p?.nextValue, "Note: drafting");
  assert.equal(keep.finish(p!.nextValue, p!.selectionStart, p!.selectionEnd, { keepProvisional: true }), null);
  const undone = keep.undo("Note: drafting");
  assert.equal(undone?.nextValue, "Note: ");

  const discard = new VoiceDictationTextSession();
  discard.begin("Note: ", 6, 6);
  const p2 = discard.onPartial("temp", "Note: ", 6, 6);
  const reverted = discard.finish(p2!.nextValue, p2!.selectionStart, p2!.selectionEnd, { keepProvisional: false });
  assert.equal(reverted?.nextValue, "Note: ");
  assert.equal(reverted?.selectionStart, 6);
});

test("respects maxLength without splitting surrogate pairs", () => {
  const session = new VoiceDictationTextSession({ maxLength: 5 });
  session.begin("ab", 2, 2);
  // "😀" is 2 UTF-16 code units; "c😀d" would put "😀" at indices 3..4 (fits 5),
  // while "cd😀" puts high surrogate at index 4 (must drop the emoji cleanly).
  const edit = session.onFinal("cd😀", "ab", 2, 2);
  assert.equal(edit?.nextValue, "ab cd");
  assert.equal(edit?.nextValue.length, 5);
});

test("applyDictationEditToField syncs textarea value, selection, and MessageInput state without tripping bypassed sync", () => {
  const textarea = document.createElement("textarea");
  textarea.value = "Hi ";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.setSelectionRange(3, 3);

  const synced: Array<{ value: string; caret: number }> = [];
  const session = new VoiceDictationTextSession();
  session.begin(textarea.value, textarea.selectionStart, textarea.selectionEnd);

  const edit = session.onPartial("there", textarea.value, textarea.selectionStart, textarea.selectionEnd);
  assert.ok(edit);
  const applied = applyDictationEditToField(textareaComposerField(textarea), edit, {
    syncComposerValue: (value, caret) => synced.push({ value, caret }),
  });

  assert.equal(applied, true);
  assert.equal(textarea.value, "Hi there");
  assert.equal(textarea.selectionStart, 8);
  assert.equal(textarea.selectionEnd, 8);
  assert.deepEqual(synced, [{ value: "Hi there", caret: 8 }]);

  textarea.remove();
});

test("utterance refine replaces by id in place (out-of-order and during live partial) while preserving caret", () => {
  const session = new VoiceDictationTextSession();
  session.begin("前缀：", 3, 3);

  const f1 = session.onFinal("呃那个明天三点", "前缀：", 3, 3, 1);
  assert.equal(f1?.nextValue, "前缀：呃那个明天三点");
  assert.equal(f1?.selectionEnd, 10);

  // User starts speaking utterance 2 (live partial) while utterance 1 refine is in flight.
  const p2 = session.onPartial("不对改", f1!.nextValue, f1!.selectionStart, f1!.selectionEnd);
  assert.equal(p2?.nextValue, "前缀：呃那个明天三点不对改");
  assert.deepEqual(p2?.provisionalRange, { start: 10, end: 13 });

  // Utterance 1 refine arrives late and shrinks length by 2 chars; shifts live partial & caret cleanly.
  const r1 = session.onRefined(
    { scope: "utterance", id: 1, text: "明天三点。", raw: "呃那个明天三点" },
    p2!.nextValue,
    p2!.selectionStart,
    p2!.selectionEnd,
  );
  assert.ok(r1);
  assert.equal(r1.kind, "refined");
  assert.equal(r1.nextValue, "前缀：明天三点。不对改");
  assert.equal(r1.selectionStart, 11);
  assert.equal(r1.selectionEnd, 11);
  assert.deepEqual(r1.provisionalRange, { start: 8, end: 11 });

  // Finalize utterance 2, then refine utterance 2 while caret stays right after it.
  const f2 = session.onFinal("不对改四点", r1.nextValue, r1.selectionStart, r1.selectionEnd, 2);
  assert.equal(f2?.nextValue, "前缀：明天三点。不对改四点");

  // Caret strictly inside utterance 2 skips refinement so we never yank text under user's cursor.
  assert.equal(
    session.onRefined(
      { scope: "utterance", id: 2, text: "不对，改四点。", raw: "不对改四点" },
      f2!.nextValue,
      10,
      10,
    ),
    null,
  );

  // Caret placed strictly before utterance 2 stays at offset 0.
  const r2 = session.onRefined(
    { scope: "utterance", id: 2, text: "不对，改四点。", raw: "不对改四点" },
    f2!.nextValue,
    0,
    0,
  );
  assert.ok(r2);
  assert.equal(r2.nextValue, "前缀：明天三点。不对，改四点。");
  assert.equal(r2.selectionStart, 0);
  assert.equal(r2.selectionEnd, 0);

  // No-op utterance refine produces no edit.
  assert.equal(
    session.onRefined(
      { scope: "utterance", id: 2, text: "不对，改四点。", raw: "不对改四点" },
      r2.nextValue,
      r2.nextValue.length,
      r2.nextValue.length,
    ),
    null,
  );
});

test("session refine replaces full span with caret at segment end, and one Cmd+Z takes back the whole session", () => {
  const session = new VoiceDictationTextSession();

  // Session 1: verify prior session undo history stays preserved beneath session 2.
  session.begin("Draft: ", 7, 7);
  const s1f = session.onFinal("第一段", "Draft: ", 7, 7, 1);
  session.finish(s1f!.nextValue, s1f!.selectionStart, s1f!.selectionEnd);

  // Session 2: two utterances with both utterance refine and session refine.
  session.begin(s1f!.nextValue, s1f!.selectionStart, s1f!.selectionEnd);
  const u1 = session.onFinal("呃明天三点开会", s1f!.nextValue, 10, 10, 1)!;
  const u1Ref = session.onRefined(
    { scope: "utterance", id: 1, text: "明天三点开会。", raw: "呃明天三点开会" },
    u1.nextValue,
    u1.selectionStart,
    u1.selectionEnd,
  )!;
  const u2 = session.onFinal("不对改四点", u1Ref.nextValue, u1Ref.selectionStart, u1Ref.selectionEnd, 2)!;
  session.enterFinishing(u2.nextValue);
  const u2Ref = session.onRefined(
    { scope: "utterance", id: 2, text: "不对，改四点。", raw: "不对改四点" },
    u2.nextValue,
    u2.selectionStart,
    u2.selectionEnd,
  )!;
  assert.equal(u2Ref.nextValue, "Draft: 第一段明天三点开会。不对，改四点。");

  const sessRef = session.onRefined(
    { scope: "session", text: "明天四点开会。", raw: "呃明天三点开会不对改四点" },
    u2Ref.nextValue,
    u2Ref.selectionStart,
    u2Ref.selectionEnd,
  )!;
  assert.equal(sessRef.nextValue, "Draft: 第一段明天四点开会。");
  assert.equal(sessRef.selectionStart, "Draft: 第一段明天四点开会。".length);
  session.finish(sessRef.nextValue, sessRef.selectionStart, sessRef.selectionEnd);

  // 1st Cmd+Z -> session 2 (both utterances and their refinements) is gone, back to session 1.
  const z1 = session.undo("Draft: 第一段明天四点开会。")!;
  assert.equal(z1.nextValue, "Draft: 第一段");
  assert.equal(z1.selectionStart, 10);
  // 2nd Cmd+Z -> removes session 1.
  const z2 = session.undo(z1.nextValue)!;
  assert.equal(z2.nextValue, "Draft: ");
  assert.equal(session.undo(z2.nextValue), null);

  // Replacing a selection in the middle keeps trailing suffix and places caret at refined segment end.
  const mid = new VoiceDictationTextSession();
  mid.begin("Hello world!", 6, 11);
  const m1 = mid.onFinal("uh Raft", "Hello world!", 6, 11, 1)!;
  assert.equal(m1.nextValue, "Hello uh Raft!");
  const mRef = mid.onRefined(
    { scope: "session", text: "Raft", raw: "uh Raft" },
    m1.nextValue,
    m1.selectionStart,
    m1.selectionEnd,
  )!;
  assert.equal(mRef.nextValue, "Hello Raft!");
  assert.equal(mRef.selectionStart, 10);
  assert.equal(mRef.selectionEnd, 10);
  const mz1 = mid.undo("Hello Raft!")!;
  assert.equal(mz1.nextValue, "Hello world!");
  assert.equal(mz1.selectionStart, 6);
  assert.equal(mz1.selectionEnd, 11);
});

test("English multi-utterance refine preserves spacing after sentence punctuation and discards session refine on user edits", () => {
  const session = new VoiceDictationTextSession();
  session.begin("", 0, 0);
  const f1 = session.onFinal("uh hello", "", 0, 0, 1)!;
  const r1 = session.onRefined({ scope: "utterance", id: 1, text: "Hello.", raw: "uh hello" }, f1.nextValue, f1.selectionStart, f1.selectionEnd)!;
  assert.equal(r1.nextValue, "Hello.");

  const f2 = session.onFinal("uh world", r1.nextValue, r1.selectionStart, r1.selectionEnd, 2)!;
  assert.equal(f2.nextValue, "Hello. uh world");
  const r2 = session.onRefined({ scope: "utterance", id: 2, text: "World.", raw: "uh world" }, f2.nextValue, f2.selectionStart, f2.selectionEnd)!;
  assert.equal(r2.nextValue, "Hello. World.");

  // User edits composer during finishing -> both late utterance and session refines are discarded.
  session.enterFinishing(r2.nextValue);
  session.markUserEditedDuringFinishing();
  assert.equal(
    session.onRefined({ scope: "session", text: "Hello, world.", raw: "uh hello uh world" }, r2.nextValue, r2.selectionStart, r2.selectionEnd),
    null,
  );

  // Manual value change during finishing without explicit mark also discards session refine.
  const session2 = new VoiceDictationTextSession();
  session2.begin("", 0, 0);
  const a1 = session2.onFinal("呃明天开会", "", 0, 0, 1)!;
  session2.enterFinishing(a1.nextValue);
  assert.equal(
    session2.onRefined({ scope: "session", text: "明天开会。", raw: "呃明天开会" }, "呃明天开会！手改", 8, 8),
    null,
  );
});

test("session refine respects holt-live 8,000-char cap latch and never deletes trailing uncapped utterances", () => {
  const session = new VoiceDictationTextSession();
  session.begin("", 0, 0);
  const u1Text = "第一句" + "甲".repeat(97);
  const u2Text = "乙".repeat(7950);
  const u3Text = "第三句尾巴";

  const f1 = session.onFinal(u1Text, "", 0, 0, 1)!;
  const f2 = session.onFinal(u2Text, f1.nextValue, f1.selectionStart, f1.selectionEnd, 2)!;
  const f3 = session.onFinal(u3Text, f2.nextValue, f2.selectionStart, f2.selectionEnd, 3)!;
  session.enterFinishing(f3.nextValue);

  const refinedU1 = "第一句精修。" + "甲".repeat(94);
  const sess = session.onRefined(
    { scope: "session", text: refinedU1, raw: u1Text },
    f3.nextValue,
    f3.selectionStart,
    f3.selectionEnd,
  )!;
  assert.equal(sess.nextValue, `${refinedU1}${u2Text}${u3Text}`);
  assert.equal(sess.selectionEnd, sess.nextValue.length);
  const undone = session.undo(sess.nextValue)!;
  assert.equal(undone.nextValue, "", "one Undo takes back the session, refined part and trailing utterances alike");
});

test("post-stop late final inserts before appended user typing, shifts caret, and keeps refine discarded", () => {
  // Case 1 (1.2 s early stop, no active partial): user appends " XYZ" after committed text.
  const s1 = new VoiceDictationTextSession();
  s1.begin("", 0, 0);
  const f1 = s1.onFinal("Testing staging composer.", "", 0, 0, 1)!;
  s1.enterFinishing(f1.nextValue);
  s1.markUserEditedDuringFinishing();

  const typed1 = `${f1.nextValue} XYZ`;
  const late1 = s1.onFinal("Please ship it on.", typed1, typed1.length, typed1.length, 2)!;
  assert.equal(late1.nextValue, "Testing staging composer. Please ship it on. XYZ");
  assert.equal(late1.selectionStart, late1.nextValue.length);
  assert.equal(late1.selectionEnd, late1.nextValue.length);
  assert.equal(late1.preferNativeUndo, false);
  // Subsequent refine stays discarded because the user already edited.
  assert.equal(
    s1.onRefined(
      { scope: "session", text: "Testing staging composer. Please ship it on Friday.", raw: "Testing staging composer. Please ship it on." },
      late1.nextValue,
      late1.selectionStart,
      late1.selectionEnd,
    ),
    null,
  );

  // Case 2 (0.4 s early stop, late partial arrived before user typed " XYZ"):
  // late final replaces the intact provisional span and shifts user caret by +delta.
  const s2 = new VoiceDictationTextSession();
  s2.begin("", 0, 0);
  const p2 = s2.onPartial("Please ship", "", 0, 0)!;
  s2.enterFinishing(p2.nextValue);
  const p2Late = s2.onPartial("Please ship it", p2.nextValue, p2.selectionStart, p2.selectionEnd)!;
  s2.markUserEditedDuringFinishing();

  // Late partial arriving AFTER user starts typing is ignored (no flicker).
  const typed2 = `${p2Late.nextValue} XYZ`;
  assert.equal(s2.onPartial("Please ship it on", typed2, typed2.length, typed2.length), null);

  const late2 = s2.onFinal("Please ship it on Friday.", typed2, typed2.length, typed2.length, 1)!;
  assert.equal(late2.nextValue, "Please ship it on Friday. XYZ");
  assert.equal(late2.selectionStart, late2.nextValue.length);
  assert.equal(late2.selectionEnd, late2.nextValue.length);
  assert.equal(late2.provisionalRange, null);
  assert.equal(
    s2.onRefined(
      { scope: "utterance", id: 1, text: "Please ship it on Friday!", raw: "Please ship it on Friday." },
      late2.nextValue,
      late2.selectionStart,
      late2.selectionEnd,
    ),
    null,
  );

  // Case 3: user appends ASCII text without a leading space -> clean joining space added.
  const s3 = new VoiceDictationTextSession();
  s3.begin("", 0, 0);
  const f3 = s3.onFinal("Done.", "", 0, 0, 1)!;
  s3.enterFinishing(f3.nextValue);
  s3.markUserEditedDuringFinishing();
  const typed3 = `${f3.nextValue}XYZ`;
  const late3 = s3.onFinal("Next step.", typed3, typed3.length, typed3.length, 2)!;
  assert.equal(late3.nextValue, "Done. Next step. XYZ");
  assert.equal(late3.selectionStart, late3.nextValue.length);
  assert.equal(late3.selectionEnd, late3.nextValue.length);
});

test("post-stop late final is discarded if user edited inside or before the dictated range", () => {
  // Edit inside dictated range.
  const s1 = new VoiceDictationTextSession();
  s1.begin("", 0, 0);
  const p1 = s1.onPartial("Please ship it", "", 0, 0)!;
  s1.enterFinishing(p1.nextValue);
  s1.markUserEditedDuringFinishing();
  assert.equal(s1.onFinal("Please ship it on Friday.", "Please send it", 14, 14, 1), null);
  // Even if user later restores the text, the range-modified latch stays closed.
  assert.equal(s1.onFinal("Another word.", "Please ship it", 14, 14, 2), null);

  // Edit before dictated range (mid-draft dictation).
  const s2 = new VoiceDictationTextSession();
  s2.begin("Intro:  tail", 7, 7);
  const f2 = s2.onFinal("hello", "Intro:  tail", 7, 7, 1)!;
  assert.equal(f2.nextValue, "Intro: hello tail");
  s2.enterFinishing(f2.nextValue);
  s2.markUserEditedDuringFinishing();
  assert.equal(s2.onFinal("world", "Prefix: hello tail", 18, 18, 2), null);
});

test("post-stop late final respects CJK IME composition and non-editing caret jumps", () => {
  // CJK IME immediately after stop: buffered during composition, inserted before committed CJK.
  const s1 = new VoiceDictationTextSession();
  s1.begin("", 0, 0);
  const f1 = s1.onFinal("今天天气不错", "", 0, 0, 1)!;
  s1.enterFinishing(f1.nextValue);
  s1.onCompositionStart();
  assert.equal(s1.onFinal("，适合出门", f1.nextValue, 6, 6, 2), null);
  const afterIme = `${f1.nextValue}，晚上去吃饭`;
  const flushed = s1.onCompositionEnd(afterIme, afterIme.length, afterIme.length)!;
  assert.equal(flushed.nextValue, "今天天气不错，适合出门，晚上去吃饭");
  assert.equal(flushed.selectionStart, flushed.nextValue.length);
  assert.equal(flushed.selectionEnd, flushed.nextValue.length);

  // Caret moved to earlier paragraph after stop (without editing): late final stays at original span,
  // leaves the user's caret at index 0, and discards subsequent refine.
  const s2 = new VoiceDictationTextSession();
  s2.begin("First line\n", 11, 11);
  const p2 = s2.onPartial("Second", "First line\n", 11, 11)!;
  s2.enterFinishing(p2.nextValue);
  const late2 = s2.onFinal("Second line.", p2.nextValue, 0, 0, 1)!;
  assert.equal(late2.nextValue, "First line\nSecond line.");
  assert.equal(late2.selectionStart, 0);
  assert.equal(late2.selectionEnd, 0);
  assert.equal(
    s2.onRefined({ scope: "session", text: "Second line!", raw: "Second line." }, late2.nextValue, 0, 0),
    null,
  );
});

test("post-stop caret click inside dictated span without editing keeps late final, preserves caret, and drops refine", () => {
  // Case 1 (InNOut item 4): caret clicked at offset 10 inside an active provisional span, no text changed.
  const s1 = new VoiceDictationTextSession();
  s1.begin("", 0, 0);
  const p1 = s1.onPartial("Hello team, we are testing streaming voice dictation in the Raft composer.", "", 0, 0)!;
  s1.enterFinishing(p1.nextValue);
  const late1 = s1.onFinal(
    "Hello team, we are testing streaming voice dictation in the Raft composer. Please ship it on.",
    p1.nextValue,
    10,
    10,
    1,
  )!;
  assert.equal(
    late1.nextValue,
    "Hello team, we are testing streaming voice dictation in the Raft composer. Please ship it on.",
  );
  assert.equal(late1.selectionStart, 10);
  assert.equal(late1.selectionEnd, 10);
  assert.equal(late1.provisionalRange, null);
  assert.equal(
    s1.onRefined(
      { scope: "session", text: "Hello team, refined.", raw: late1.nextValue },
      late1.nextValue,
      10,
      10,
    ),
    null,
  );

  // Case 2: caret inside provisional tail when late final is shorter -> clamped to new tail end.
  const s2 = new VoiceDictationTextSession();
  s2.begin("Intro: ", 7, 7);
  const p2 = s2.onPartial("much longer provisional tail", "Intro: ", 7, 7)!;
  s2.enterFinishing(p2.nextValue);
  const late2 = s2.onFinal("short", p2.nextValue, 25, 25, 1)!;
  assert.equal(late2.nextValue, "Intro: short");
  assert.equal(late2.selectionStart, "Intro: short".length);
  assert.equal(late2.selectionEnd, "Intro: short".length);

  // Case 3: non-collapsed selection overlapping provisional tail -> skip this frame only, re-evaluate next frame.
  const s3 = new VoiceDictationTextSession();
  s3.begin("", 0, 0);
  const p3 = s3.onPartial("Please ship it", "", 0, 0)!;
  s3.enterFinishing(p3.nextValue);
  assert.equal(s3.onFinal("Please ship it on", p3.nextValue, 7, 11, 1), null);
  // User collapses selection without changing text -> next late final still applies.
  const late3 = s3.onFinal("Please ship it on Friday.", p3.nextValue, 7, 7, 2)!;
  assert.equal(late3.nextValue, "Please ship it on Friday.");
  assert.equal(late3.selectionStart, 7);
  assert.equal(late3.selectionEnd, 7);

  // Case 4: caret clicked into committed text before refine arrives (no late final) -> refine is dropped.
  const s4 = new VoiceDictationTextSession();
  s4.begin("", 0, 0);
  const f4 = s4.onFinal("Already finalized text.", "", 0, 0, 1)!;
  s4.enterFinishing(f4.nextValue);
  assert.equal(
    s4.onRefined({ scope: "session", text: "Refined text!", raw: f4.nextValue }, f4.nextValue, 5, 5),
    null,
  );
});

test("overlapping selection defers latest late final past finished and flushes on collapse or force, but discards on text edit", () => {
  // 1. Select tail -> late final deferred -> newer final overwrites -> finish() keeps it -> collapse flushes with caret at collapse offset.
  const s1 = new VoiceDictationTextSession();
  s1.begin("", 0, 0);
  const p1 = s1.onPartial("Hello team, please ship", "", 0, 0)!;
  s1.enterFinishing(p1.nextValue);
  assert.equal(s1.onFinal("Hello team, please ship it", p1.nextValue, 19, 23, 1), null);
  assert.equal(s1.hasDeferredLateFinal, true);
  assert.equal(s1.onFinal("Hello team, please ship it on Friday.", p1.nextValue, 19, 23, 2), null);
  assert.equal(s1.hasDeferredLateFinal, true);

  // Still overlapping -> flush(false) waits.
  assert.equal(s1.flushDeferredLateFinal(p1.nextValue, 19, 23, false), null);
  assert.equal(s1.hasDeferredLateFinal, true);

  // Session finishes while selection is still active -> deferred final survives!
  assert.equal(s1.finish(p1.nextValue, 19, 23, { keepProvisional: true }), null);
  assert.equal(s1.hasDeferredLateFinal, true);

  // User collapses selection at offset 19 (e.g. ArrowLeft or click) -> latest deferred final writes, caret stays at 19.
  const flushed1 = s1.flushDeferredLateFinal(p1.nextValue, 19, 19, false)!;
  assert.equal(flushed1.nextValue, "Hello team, please ship it on Friday.");
  assert.equal(flushed1.selectionStart, 19);
  assert.equal(flushed1.selectionEnd, 19);
  assert.equal(s1.hasDeferredLateFinal, false);

  // 2. Blur / pre-send force flush applies even while selection still overlaps when text is unchanged.
  const s2 = new VoiceDictationTextSession();
  s2.begin("", 0, 0);
  const p2 = s2.onPartial("Hello composer.", "", 0, 0)!;
  s2.enterFinishing(p2.nextValue);
  assert.equal(s2.onFinal("Hello composer. Please ship it on.", p2.nextValue, 11, 15, 1), null);
  assert.equal(s2.finish(p2.nextValue, 11, 15, { keepProvisional: true }), null);
  const forced = s2.flushDeferredLateFinal(p2.nextValue, 11, 15, true)!;
  assert.equal(forced.nextValue, "Hello composer. Please ship it on.");
  assert.equal(forced.selectionStart, forced.nextValue.length);
  assert.equal(forced.selectionEnd, forced.nextValue.length);
  assert.equal(s2.hasDeferredLateFinal, false);

  // 3. Deleting or replacing selected text discards the deferred final completely.
  const s3 = new VoiceDictationTextSession();
  s3.begin("", 0, 0);
  const p3 = s3.onPartial("Please ship", "", 0, 0)!;
  s3.enterFinishing(p3.nextValue);
  assert.equal(s3.onFinal("Please ship it on Friday.", p3.nextValue, 7, 11, 1), null);
  assert.equal(s3.finish(p3.nextValue, 7, 11, { keepProvisional: true }), null);
  assert.equal(s3.flushDeferredLateFinal("Please send", 11, 11, false), null);
  assert.equal(s3.hasDeferredLateFinal, false);
  // Even force-flush afterward returns null because the deferred final was discarded.
  assert.equal(s3.flushDeferredLateFinal("Please send", 11, 11, true), null);
});

test("a single-shot final into a blurred field without execCommand is written silently: focus stays, no input event", () => {
  const textarea = document.createElement("textarea");
  textarea.value = "Hi ";
  document.body.appendChild(textarea);
  const button = document.createElement("button");
  document.body.appendChild(button);
  button.focus();
  const inputs: string[] = [];
  textarea.addEventListener("input", (event) => inputs.push((event as InputEvent).inputType));
  const synced: string[] = [];
  applyDictationEditToField(textareaComposerField(textarea), {
    kind: "final",
    nextValue: "Hi there",
    replaceStart: 3,
    replaceEnd: 3,
    insertedText: "there",
    selectionStart: 8,
    selectionEnd: 8,
    provisionalRange: null,
    preferNativeUndo: true,
  }, { syncComposerValue: (value) => synced.push(value) });
  assert.equal(textarea.value, "Hi there");
  assert.ok(document.activeElement === button, "focus stays on the button");
  assert.deepEqual(inputs, []);
  assert.deepEqual(synced, ["Hi there"]);
  textarea.remove();
  button.remove();
});
