/-
  RaftFrame: the core of the agent-facing message format (#wg-ax:#81).
  Checked with Lean 4.36.0: no errors, no `sorry`.

  What is modelled: text is a list of Unicode scalar values (`Char`), a line is a
  list of characters with no line break in it, and Raft's output is a list of lines.
  A frame is one header line that Raft writes, followed by content lines that
  someone else wrote. Every content line is printed behind the gutter `│ `.

  Headers. A header is `[raft key=value key=value]`. Everything about its
  shape is proved once, for any class of key characters and any class of
  value characters (`renderHeaderOf`, `readHeaderOf`): the round trip needs
  only that `=` is not a key character and that neither a space nor `]` is a
  value character (`Delimited`); "never a content line" and "ends in `]`"
  need nothing; "holds no break" needs that no character of either class is
  the gutter or a break. It is then stated for two classes:
    * `atomChar`, ASCII letters, digits and eight marks, for keys and values
      (the closed alphabet: `Header`, `readHeader`, `isRaftLine`, `parseStrict`);
    * `atomChar` keys and `valueChar` values (`ValueHeader`, `readValueHeader`).
      `valueChar` is the value class of the shipped header grammar: every
      character except white space, `]`, `=`, a break and the gutter. So a
      value may be an emoji, a list of handles with commas, `?`, or a handle
      that is not ASCII.
  What is proved is the structure, for every value the header grammar admits.
  WHICH values a given field may hold (a handle, a task ref, one emoji, a
  time, `?`) is that field's own closed type; it is not modelled here, and it
  is tested in TypeScript. `valueChar` admits invisible and look-alike
  characters. The field types keep the invisible ones out; look-alike letters
  pass them, and only the naming rules applied when a handle or a channel is
  created keep those out. Nothing in this file does either.

  Trusted base (what we assume and do not prove here):
    T1. Entry: the TypeScript side hands this code Unicode scalar values. A lone
        surrogate in a JS string is replaced by U+FFFD before anything else.
        (In Lean, `Char` is a scalar value by construction, so this is an
        assumption about the boundary, not an `axiom` declaration.)
    T2. `isBreak` below is the complete table of characters that any reader
        (terminal, model tokenizer, our parsers) may treat as ending a line.
    T3. The TypeScript that ships computes the same functions as these
        definitions. Checked by the shared test vectors where it can be:
        the line split and the gutter test exactly; `valueChar` against the
        shipped value class on every scalar value (the vectors hold the list
        of scalar values `valueChar` is false for). `atomChar` is ASCII only
        (`Char.isAlphanum`), and the vectors include non-ASCII letters and
        digits so that a widening of the closed alphabet fails. A name that
        is not ASCII (handles may be) is not an `Atom`, but it is a run of
        `valueChar`, and that is how it stands in a header value.
    T4. Scope. The theorems are about text that Raft renders: a delivery, or the
        result of a `raft` command. Text an agent brings in some other way (a
        file it reads, a web page, another tool) never passed through `render`,
        so nothing here says a `[raft ...]` line cannot appear in it. The
        standing prompt says that only Raft's deliveries and `raft` results
        carry frames.

  Not modelled: the kind word after `[raft` in a shipped header, the shipped
  key shape (`[a-z][a-z0-9_]*`, a subset of `atomChar` runs), that a shipped
  value is not empty, and that a shipped header naming a key twice is refused.

  Note on CR LF: it is two break characters, so it yields one empty content
  line. Harmless; the test vectors fix this behaviour on both sides.

  This file declares no `axiom`. `#print axioms` at the end shows what each
  theorem depends on.
-/
namespace RaftFrame

abbrev Line := List Char

/-- T2: the line-break table. -/
def isBreak (c : Char) : Bool :=
  c = '\n' || c = '\r' || c = '\x0b' || c = '\x0c' ||
  c = '\x1c' || c = '\x1d' || c = '\x1e' ||
  c = '\u0085' || c = '\u2028' || c = '\u2029'

/-- The gutter printed in front of every line someone else wrote. -/
def gutter : Line := ['│', ' ']

/-! ## Core function 1: content → lines -/

/-- Split text into lines at every break character. Total; never drops text. -/
def splitLines : List Char → List Line
  | [] => [[]]
  | c :: cs =>
    match splitLines cs with
    | [] => [[]]
    | l :: ls => if isBreak c then [] :: l :: ls else (c :: l) :: ls

/-! ## Headers

  A header is `[raft key=value key=value]`. Its shape is defined once, for any
  class `k` of key characters and any class `v` of value characters, and used
  twice below: with the ASCII class `atomChar` for both (the closed alphabet),
  and with `atomChar` keys and `valueChar` values (the values the shipped
  header grammar admits). -/

/-- The ASCII field class: letters, digits and eight marks. No space, no `=`,
    no brackets, no break. -/
def atomChar (c : Char) : Bool :=
  c.isAlphanum || c = '-' || c = '_' || c = '.' || c = ':' ||
  c = '#' || c = '@' || c = '~' || c = '+'

/-- White space as a JavaScript regular expression's `\s` reads it (with the
    `u` flag): U+0009..U+000D, U+0020, U+00A0, U+1680, U+2000..U+200A, U+2028,
    U+2029, U+202F, U+205F, U+3000, U+FEFF. -/
def jsSpace (c : Char) : Bool :=
  c = '\t' || c = '\n' || c = '\x0b' || c = '\x0c' || c = '\r' || c = ' ' ||
  c = '\u00a0' || c = '\u1680' ||
  c = '\u2000' || c = '\u2001' || c = '\u2002' || c = '\u2003' || c = '\u2004' || c = '\u2005' ||
  c = '\u2006' || c = '\u2007' || c = '\u2008' || c = '\u2009' || c = '\u200a' ||
  c = '\u2028' || c = '\u2029' || c = '\u202f' || c = '\u205f' || c = '\u3000' || c = '\ufeff'

/-- The shipped header value class (`RAFT_FRAME_VALUE_SOURCE`): any character
    that is not white space, `]`, `=`, a break character or the gutter. The
    shared vectors hold every scalar value this is false for, and the test
    compares that list with the shipped grammar on every scalar value. -/
def valueChar (c : Char) : Bool :=
  !jsSpace c && c != ']' && c != '=' && !isBreak c && c != '│'

/-- A run of characters of the class `p` (possibly empty). -/
structure Run (p : Char → Bool) where
  chars : List Char
  ok : ∀ c ∈ chars, p c = true

structure FieldOf (k v : Char → Bool) where
  key : Run k
  val : Run v

structure HeaderOf (k v : Char → Bool) where
  fields : List (FieldOf k v)

def renderFieldsOf {k v : Char → Bool} : List (FieldOf k v) → List Char
  | [] => []
  | f :: fs => ' ' :: (f.key.chars ++ '=' :: f.val.chars) ++ renderFieldsOf fs

/-- `[raft key=value key=value]` -/
def renderHeaderOf {k v : Char → Bool} (h : HeaderOf k v) : Line :=
  '[' :: 'r' :: 'a' :: 'f' :: 't' :: (renderFieldsOf h.fields ++ [']'])

/-! The ASCII instance: keys and values are both `atomChar` runs. -/

abbrev Atom := Run atomChar
abbrev Field := FieldOf atomChar atomChar
abbrev Header := HeaderOf atomChar atomChar

abbrev renderFields : List Field → List Char := renderFieldsOf

/-- `[raft key=value key=value]` -/
abbrev renderHeader (h : Header) : Line := renderHeaderOf h

/-! The value instance: `atomChar` keys (the shipped keys are `[a-z][a-z0-9_]*`,
    inside `atomChar`), `valueChar` values. -/

abbrev ValueField := FieldOf atomChar valueChar
abbrev ValueHeader := HeaderOf atomChar valueChar

/-- `[raft key=value key=value]`, the values of the shipped value class. -/
abbrev renderValueHeader (h : ValueHeader) : Line := renderHeaderOf h

/-! ## Core function 2: frames → lines -/

structure Frame where
  head : Line
  body : List Line

def renderFrame (f : Frame) : List Line :=
  f.head :: f.body.map (gutter ++ ·)

def render (fs : List Frame) : List Line :=
  (fs.map renderFrame).flatten

/-- What Raft prints for one item: its header, then the content behind the gutter. -/
def mkFrameOf {k v : Char → Bool} (item : HeaderOf k v × List Char) : Frame :=
  ⟨renderHeaderOf item.1, splitLines item.2⟩

abbrev mkFrame (item : Header × List Char) : Frame := mkFrameOf item

abbrev mkValueFrame (item : ValueHeader × List Char) : Frame := mkFrameOf item

/-! ## Core function 3: lines → frames (the filter / parser)

  The decision is local: one line, looked at alone, is either a content line
  (it starts with the gutter) or it starts a new frame. -/

def stripGutter : Line → Option Line
  | '│' :: ' ' :: rest => some rest
  | '│' :: rest => some rest
  | _ => none

/-- A content line is recognised by its first character alone. Raft prints
    `│ ` (with the space); a reader that lost a trailing space on an empty
    content line still sees a content line. -/
theorem stripGutter_some_head (l c : Line) (h : stripGutter l = some c) : ∃ t, l = '│' :: t := by
  unfold stripGutter at h
  split at h
  · exact ⟨_, rfl⟩
  · exact ⟨_, rfl⟩
  · cases h

/-- Any line starting with `│` is a content line. -/
theorem stripGutter_bar (t : Line) : ∃ c, stripGutter ('│' :: t) = some c := by
  cases t with
  | nil => exact ⟨[], rfl⟩
  | cons a r =>
    by_cases h : a = ' '
    · subst h; exact ⟨r, rfl⟩
    · refine ⟨a :: r, ?_⟩
      unfold stripGutter
      split
      · rename_i heq; injection heq with _ h2; injection h2 with h3 _; exact absurd h3 h
      · rename_i heq; injection heq with _ h2; exact h2.symm ▸ rfl
      · rename_i h1 h2; exact absurd rfl (h2 _)

def step (l : Line) (acc : List Line × List Frame) : List Line × List Frame :=
  match stripGutter l with
  | some c => (c :: acc.1, acc.2)
  | none => ([], ⟨l, acc.1⟩ :: acc.2)

def parse (ls : List Line) : List Frame :=
  (ls.foldr step ([], [])).2

/-! ## Theorems -/

theorem stripGutter_gutter (l : Line) : stripGutter (gutter ++ l) = some l := rfl

/-- P1. Whatever the content is, every line printed for it is a content line. -/
theorem content_lines_guttered (s : List Char) :
    ∀ l ∈ (splitLines s).map (gutter ++ ·), ∃ c, stripGutter l = some c := by
  intro l hl
  rcases List.mem_map.mp hl with ⟨c, _, rfl⟩
  exact ⟨c, rfl⟩

/-- A header starts with `[`, so it is never a content line, whatever its fields hold. -/
theorem renderHeaderOf_not_content {k v : Char → Bool} (h : HeaderOf k v) :
    stripGutter (renderHeaderOf h) = none := rfl

theorem renderHeader_not_content (h : Header) : stripGutter (renderHeader h) = none := rfl

theorem renderValueHeader_not_content (h : ValueHeader) :
    stripGutter (renderValueHeader h) = none := rfl

theorem foldr_body (body : List Line) (acc : List Line × List Frame) :
    (body.map (gutter ++ ·)).foldr step acc = (body ++ acc.1, acc.2) := by
  induction body with
  | nil => rfl
  | cons b bs ih => simp [ih, step, stripGutter_gutter]

theorem foldr_render (fs : List Frame) (hfs : ∀ f ∈ fs, stripGutter f.head = none) :
    (render fs).foldr step ([], []) = ([], fs) := by
  induction fs with
  | nil => rfl
  | cons f rest ih =>
    have hf : stripGutter f.head = none := hfs f (List.mem_cons_self ..)
    have hrest := ih (fun g hg => hfs g (List.mem_cons_of_mem _ hg))
    cases f with
    | mk head body =>
      simp only [render, List.map_cons, List.flatten_cons, renderFrame, List.cons_append,
        List.foldr_cons, List.foldr_append] at *
      rw [hrest, foldr_body]
      simp [step, hf]

/-- P2. Parsing what was rendered gives back exactly the frames that were rendered. -/
theorem parse_render (fs : List Frame) (hfs : ∀ f ∈ fs, stripGutter f.head = none) :
    parse (render fs) = fs := by
  simp [parse, foldr_render fs hfs]

/-- Main result. For any list of items, whatever characters their contents hold,
    the parser finds exactly the items Raft wrote, in order, with their contents:
    content cannot add a frame, remove one, or change a header. -/
theorem no_forgeryOf {k v : Char → Bool} (items : List (HeaderOf k v × List Char)) :
    parse (render (items.map mkFrameOf)) = items.map mkFrameOf := by
  apply parse_render
  intro f hf
  rcases List.mem_map.mp hf with ⟨item, _, rfl⟩
  rfl

theorem no_forgery (items : List (Header × List Char)) :
    parse (render (items.map mkFrame)) = items.map mkFrame := no_forgeryOf items

/-- The same for headers whose values are of the shipped value class. -/
theorem no_forgery_value (items : List (ValueHeader × List Char)) :
    parse (render (items.map mkValueFrame)) = items.map mkValueFrame := no_forgeryOf items

/-- Lines produced from content hold no break character, so printing them one
    per physical line and reading them back cannot change where lines begin. -/
theorem splitLines_no_break (s : List Char) :
    ∀ l ∈ splitLines s, ∀ c ∈ l, isBreak c = false := by
  induction s with
  | nil => intro l hl c hc; simp [splitLines] at hl; subst hl; cases hc
  | cons a as ih =>
    intro l hl c hc
    unfold splitLines at hl
    split at hl
    · simp at hl; subst hl; cases hc
    · rename_i l0 ls heq
      rw [heq] at ih
      by_cases hb : isBreak a = true
      · simp [hb] at hl
        rcases hl with rfl | rfl | h
        · cases hc
        · exact ih _ (List.mem_cons_self ..) c hc
        · exact ih _ (List.mem_cons_of_mem _ h) c hc
      · simp [hb] at hl
        rcases hl with rfl | h
        · rcases List.mem_cons.mp hc with rfl | hc'
          · simpa using hb
          · exact ih _ (List.mem_cons_self ..) c hc'
        · exact ih _ (List.mem_cons_of_mem _ h) c hc

/-- P3 (first half). A header field character is never a line break. -/
theorem atomChar_not_break (c : Char) (h : atomChar c = true) : isBreak c = false := by
  cases hb : isBreak c with
  | false => rfl
  | true =>
    simp only [isBreak, Bool.or_eq_true, decide_eq_true_eq] at hb
    rcases hb with (((((((((rfl | rfl) | rfl) | rfl) | rfl) | rfl) | rfl) | rfl) | rfl) | rfl) <;>
      exact absurd h (by decide)

/-- A character of the shipped value class is never a line break. -/
theorem valueChar_not_break (c : Char) (h : valueChar c = true) : isBreak c = false := by
  simp only [valueChar, Bool.and_eq_true, Bool.not_eq_true'] at h
  exact h.1.2

/-- No white space character is in the ASCII class. -/
theorem jsSpace_not_atomChar (c : Char) (h : jsSpace c = true) : atomChar c = false := by
  simp only [jsSpace, Bool.or_eq_true, decide_eq_true_eq] at h
  repeat' rcases h with h | h
  all_goals decide

/-- The ASCII class is inside the shipped value class. -/
theorem atomChar_valueChar (c : Char) (h : atomChar c = true) : valueChar c = true := by
  have hs : jsSpace c = false := by
    cases hj : jsSpace c with
    | false => rfl
    | true => rw [jsSpace_not_atomChar c hj] at h; cases h
  have hb := atomChar_not_break c h
  have h1 : c ≠ ']' := by intro e; subst e; exact absurd h (by decide)
  have h2 : c ≠ '=' := by intro e; subst e; exact absurd h (by decide)
  have h3 : c ≠ '│' := by intro e; subst e; exact absurd h (by decide)
  simp [valueChar, hs, hb, h1, h2, h3]

/-! ## No mixed lines: Raft's own lines are closed, and the parser is strict

  tygg, 11-27: "half a fragment must not appear either", and text must stay
  exactly as written (an agent copies it). So there is no slot for someone
  else's text inside a Raft line. A line is one of two things:

    * a content line: gutter, then text someone else wrote, unchanged;
    * a Raft line: made only of characters from a closed alphabet (field
      characters, space, `[`, `]`, `=`). Titles, names, descriptions and
      previews are never part of it; they go on content lines.

  The strict parser accepts nothing else: a line that is neither a content
  line nor a Raft line makes the whole text invalid (Warden). -/

/-- The closed alphabet of a Raft line. -/
def raftChar (c : Char) : Bool :=
  atomChar c || c = ' ' || c = '[' || c = ']' || c = '='

/-- A Raft line: not empty, and every character from the closed alphabet. -/
def isRaftLine (l : Line) : Bool :=
  !l.isEmpty && l.all raftChar

/-- A content line is never a Raft line, whatever text it carries: the gutter's
    first character is not in the closed alphabet. -/
theorem content_not_raftLine (c : Line) : isRaftLine (gutter ++ c) = false := by
  have : raftChar '│' = false := by decide
  simp [isRaftLine, gutter, List.all_cons, this]

/-- A Raft line is never a content line. -/
theorem raftLine_not_content (l : Line) (h : isRaftLine l = true) : stripGutter l = none := by
  cases hs : stripGutter l with
  | none => rfl
  | some c =>
    rcases stripGutter_some_head l c hs with ⟨t, rfl⟩
    have : raftChar '│' = false := by decide
    simp [isRaftLine, List.all_cons, this] at h

def stepS (l : Line) (acc : Option (List Line × List Frame)) : Option (List Line × List Frame) :=
  match acc with
  | none => none
  | some a =>
    match stripGutter l with
    | some c => some (c :: a.1, a.2)
    | none => if isRaftLine l then some ([], ⟨l, a.1⟩ :: a.2) else none

/-- The strict parser: `none` when any line is neither a content line nor a
    Raft line, or when content comes before the first Raft line. -/
def parseStrict (ls : List Line) : Option (List Frame) :=
  match ls.foldr stepS (some ([], [])) with
  | some ([], fs) => some fs
  | _ => none

theorem foldrS_body (body : List Line) (acc : List Line × List Frame) :
    (body.map (gutter ++ ·)).foldr stepS (some acc) = some (body ++ acc.1, acc.2) := by
  induction body with
  | nil => rfl
  | cons b bs ih => simp [ih, stepS, stripGutter_gutter]

theorem foldrS_render (fs : List Frame) (hfs : ∀ f ∈ fs, isRaftLine f.head = true) :
    (render fs).foldr stepS (some ([], [])) = some ([], fs) := by
  induction fs with
  | nil => rfl
  | cons f rest ih =>
    have hf : isRaftLine f.head = true := hfs f (List.mem_cons_self ..)
    have hg : stripGutter f.head = none := raftLine_not_content _ hf
    have hrest := ih (fun g hg => hfs g (List.mem_cons_of_mem _ hg))
    cases f with
    | mk head body =>
      simp only [render, List.map_cons, List.flatten_cons, renderFrame, List.cons_append,
        List.foldr_cons, List.foldr_append] at *
      rw [hrest, foldrS_body]
      simp [stepS, hg, hf]

/-- Strict round trip: for frames whose heads are Raft lines and whose bodies
    are ANY text, the strict parser accepts the rendering and returns exactly
    those frames. -/
theorem parseStrict_render (fs : List Frame) (hfs : ∀ f ∈ fs, isRaftLine f.head = true) :
    parseStrict (render fs) = some fs := by
  simp [parseStrict, foldrS_render fs hfs]

theorem renderFields_raftChar (fs : List Field) : ∀ c ∈ renderFields fs, raftChar c = true := by
  induction fs with
  | nil => intro c hc; cases hc
  | cons f rest ih =>
    intro c hc
    simp only [renderFields, renderFieldsOf, List.mem_cons, List.mem_append] at hc
    rcases hc with (rfl | h | rfl | h) | h
    · decide
    · simp [raftChar, f.key.ok c h]
    · decide
    · simp [raftChar, f.val.ok c h]
    · exact ih c h

/-- Every header Raft can build is a Raft line. -/
theorem renderHeader_isRaftLine (h : Header) : isRaftLine (renderHeader h) = true := by
  have hf := renderFields_raftChar h.fields
  simp only [isRaftLine, renderHeader, renderHeaderOf, List.isEmpty_cons, Bool.not_false, Bool.true_and,
    List.all_cons, List.all_append, List.all_nil, Bool.and_true]
  have h1 : (renderFields h.fields).all raftChar = true := List.all_eq_true.mpr hf
  simp [h1]
  decide

/-- Main result, strict form. For any items, whatever characters their contents
    hold, the strict parser accepts the output and finds exactly the items Raft
    wrote: content cannot add a frame, remove one, change a header, or produce
    a Raft line of its own. -/
theorem no_forgery_strict (items : List (Header × List Char)) :
    parseStrict (render (items.map mkFrame)) = some (items.map mkFrame) := by
  apply parseStrict_render
  intro f hf
  rcases List.mem_map.mp hf with ⟨item, _, rfl⟩
  exact renderHeader_isRaftLine item.1

/-! ## Raft lines from a template table

Raft's own sentences ("Next: raft task view …") use punctuation outside the
closed alphabet above. The format description lists them as templates: fixed
text plus slots. This section shows the result does not depend on the alphabet:
it holds for ANY recogniser of Raft lines that never accepts a line starting
with the gutter, and a template line whose fixed text and slot values avoid the
gutter character and line breaks is such a line. -/

/-- A character that may appear on a Raft line: not `│`, not a line break. -/
def lineSafe (c : Char) : Bool := c != '│' && !isBreak c

/-- A line made only of safe characters is never a content line. -/
theorem safe_not_content (l : Line) (h : ∀ c ∈ l, lineSafe c = true) : stripGutter l = none := by
  cases hs : stripGutter l with
  | none => rfl
  | some c =>
    rcases stripGutter_some_head l c hs with ⟨t, rfl⟩
    have := h '│' (by simp)
    simp [lineSafe] at this

/-- A line made only of safe characters holds no line break: it stays one line. -/
theorem safe_no_break (l : Line) (h : ∀ c ∈ l, lineSafe c = true) : ∀ c ∈ l, isBreak c = false := by
  intro c hc
  have := h c hc
  simp [lineSafe] at this
  simp [this.2]

/-- One piece of a template: fixed text from the table, or a slot value. -/
inductive Seg where
  | lit (cs : List Char)
  | slot (cs : List Char)

def Seg.chars : Seg → List Char
  | .lit cs => cs
  | .slot cs => cs

def renderSegs (segs : List Seg) : Line := (segs.map Seg.chars).flatten

/-- A template line is never a content line and holds no break, provided the
    fixed text is safe (checked once, on the table) and every slot value is
    safe (checked by the renderer each time it prints). -/
theorem template_not_content (segs : List Seg) (h : ∀ s ∈ segs, ∀ c ∈ s.chars, lineSafe c = true) :
    stripGutter (renderSegs segs) = none := by
  apply safe_not_content
  intro c hc
  simp only [renderSegs, List.mem_flatten, List.mem_map] at hc
  rcases hc with ⟨l, ⟨s, hs, rfl⟩, hc⟩
  exact h s hs c hc

/-- Every atom character is safe, so closed-alphabet slot values pass. -/
theorem atomChar_lineSafe (c : Char) (h : atomChar c = true) : lineSafe c = true := by
  have hb := atomChar_not_break c h
  have hg : c ≠ '│' := by
    intro e; subst e
    have : atomChar '│' = false := by decide
    rw [this] at h; cases h
  simp [lineSafe, hb, hg]

/-- Every character of the shipped value class is safe. -/
theorem valueChar_lineSafe (c : Char) (h : valueChar c = true) : lineSafe c = true := by
  have hb := valueChar_not_break c h
  have hg : c ≠ '│' := by
    intro e; subst e
    have : valueChar '│' = false := by decide
    rw [this] at h; cases h
  simp [lineSafe, hb, hg]

theorem renderFieldsOf_lineSafe {k v : Char → Bool}
    (hk : ∀ c, k c = true → lineSafe c = true) (hv : ∀ c, v c = true → lineSafe c = true)
    (fs : List (FieldOf k v)) : ∀ c ∈ renderFieldsOf fs, lineSafe c = true := by
  induction fs with
  | nil => intro c hc; cases hc
  | cons f rest ih =>
    intro c hc
    simp only [renderFieldsOf, List.mem_cons, List.mem_append] at hc
    rcases hc with (rfl | h | rfl | h) | h
    · decide
    · exact hk c (f.key.ok c h)
    · decide
    · exact hv c (f.val.ok c h)
    · exact ih c h

/-- A header is made only of safe characters, for any key and value classes
    whose characters are safe (not the gutter, not a break). -/
theorem renderHeaderOf_lineSafe {k v : Char → Bool}
    (hk : ∀ c, k c = true → lineSafe c = true) (hv : ∀ c, v c = true → lineSafe c = true)
    (h : HeaderOf k v) : ∀ c ∈ renderHeaderOf h, lineSafe c = true := by
  intro c hc
  simp only [renderHeaderOf, List.mem_cons, List.mem_append, List.mem_nil_iff, or_false] at hc
  rcases hc with rfl | rfl | rfl | rfl | rfl | h1 | rfl
  · decide
  · decide
  · decide
  · decide
  · decide
  · exact renderFieldsOf_lineSafe hk hv h.fields c h1
  · decide

/-- A header whose values are of the shipped value class is made only of safe
    characters: it is never a content line (`safe_not_content`) ... -/
theorem renderValueHeader_lineSafe (h : ValueHeader) :
    ∀ c ∈ renderValueHeader h, lineSafe c = true :=
  renderHeaderOf_lineSafe atomChar_lineSafe valueChar_lineSafe h

/-- ... and it holds no break character: it stays one line. -/
theorem renderValueHeader_no_break (h : ValueHeader) :
    ∀ c ∈ renderValueHeader h, isBreak c = false :=
  safe_no_break _ (renderValueHeader_lineSafe h)

def stepR (R : Line → Bool) (l : Line) (acc : Option (List Line × List Frame)) :
    Option (List Line × List Frame) :=
  match acc with
  | none => none
  | some a =>
    match stripGutter l with
    | some c => some (c :: a.1, a.2)
    | none => if R l then some ([], ⟨l, a.1⟩ :: a.2) else none

/-- The strict parser for any recogniser `R` of Raft lines. -/
def parseWith (R : Line → Bool) (ls : List Line) : Option (List Frame) :=
  match ls.foldr (stepR R) (some ([], [])) with
  | some ([], fs) => some fs
  | _ => none

theorem foldrR_body (R : Line → Bool) (body : List Line) (acc : List Line × List Frame) :
    (body.map (gutter ++ ·)).foldr (stepR R) (some acc) = some (body ++ acc.1, acc.2) := by
  induction body with
  | nil => rfl
  | cons b bs ih => simp [ih, stepR, stripGutter_gutter]

/-- General form of the main result. Whatever table of Raft lines the format
    description holds, as long as each head is accepted by `R` and is not a
    content line, the strict parser returns exactly the frames Raft wrote, for
    bodies holding ANY text. -/
theorem parseWith_render (R : Line → Bool) (fs : List Frame)
    (hfs : ∀ f ∈ fs, R f.head = true ∧ stripGutter f.head = none) :
    parseWith R (render fs) = some fs := by
  have key : (render fs).foldr (stepR R) (some ([], [])) = some ([], fs) := by
    induction fs with
    | nil => rfl
    | cons f rest ih =>
      have hf := hfs f (List.mem_cons_self ..)
      have hrest := ih (fun g hg => hfs g (List.mem_cons_of_mem _ hg))
      cases f with
      | mk head body =>
        simp only [render, List.map_cons, List.flatten_cons, renderFrame, List.cons_append,
          List.foldr_cons, List.foldr_append] at *
        rw [hrest, foldrR_body]
        simp [stepR, hf.1, hf.2]
  simp [parseWith, key]

/-- A content line is never taken for a Raft line by the strict parser: the
    gutter is tested first, so `R` is not even asked. -/
theorem stepR_content (R : Line → Bool) (c : Line) (a : List Line × List Frame) :
    stepR R (gutter ++ c) (some a) = some (c :: a.1, a.2) := by
  simp [stepR, stripGutter_gutter]

/-! ## One string: joining lines and splitting them back

Raft sends its lines as one string, joined with `\n`. Splitting that string
gives back exactly the lines, as long as no line holds a break character:
content lines come from `splitLines` (so they hold none), and Raft lines hold
none by `safe_no_break`. -/

def joinLines : List Line → List Char
  | [] => []
  | [l] => l
  | l :: l' :: ls => l ++ '\n' :: joinLines (l' :: ls)

theorem splitLines_ne_nil (s : List Char) : splitLines s ≠ [] := by
  induction s with
  | nil => simp [splitLines]
  | cons c cs ih =>
    unfold splitLines
    cases h : splitLines cs with
    | nil => simp
    | cons l ls => by_cases hb : isBreak c = true <;> simp [hb]

theorem splitLines_append (l : Line) (hl : ∀ c ∈ l, isBreak c = false) (rest : List Char)
    (h : Line) (t : List Line) (hr : splitLines rest = h :: t) :
    splitLines (l ++ rest) = (l ++ h) :: t := by
  induction l with
  | nil => simpa using hr
  | cons c cs ih =>
    have hc : isBreak c = false := hl c (by simp)
    have := ih (fun d hd => hl d (by simp [hd]))
    simp [splitLines, this, hc]

theorem splitLines_line (l : Line) (hl : ∀ c ∈ l, isBreak c = false) : splitLines l = [l] := by
  have := splitLines_append l hl [] [] [] (by simp [splitLines])
  simpa using this

theorem splitLines_break (rest : List Char) : splitLines ('\n' :: rest) = [] :: splitLines rest := by
  have hb : isBreak '\n' = true := by decide
  cases h : splitLines rest with
  | nil => exact absurd h (splitLines_ne_nil rest)
  | cons l ls => simp [splitLines, h, hb]

/-- Join then split is the identity on any non-empty list of break-free lines. -/
theorem split_join (ls : List Line) (hne : ls ≠ [])
    (h : ∀ l ∈ ls, ∀ c ∈ l, isBreak c = false) : splitLines (joinLines ls) = ls := by
  induction ls with
  | nil => exact absurd rfl hne
  | cons l rest ih =>
    cases rest with
    | nil => simpa [joinLines] using splitLines_line l (h l (by simp))
    | cons l' ls =>
      have ih' := ih (by simp) (fun m hm => h m (by simp [hm]))
      have hbr := splitLines_break (joinLines (l' :: ls))
      rw [ih'] at hbr
      have := splitLines_append l (h l (by simp)) _ [] (l' :: ls) hbr
      simpa [joinLines] using this

end RaftFrame


/-! ## Reading a header back, and frames back into items

`readHeaderOf k v` is the reader for the one line shape `renderHeaderOf`
writes. It decides where a field starts and ends from the characters alone: a
space starts a field, the first character outside `k` ends the key and must be
`=`, the first character outside `v` ends the value and must be a space or
the closing `]`, and `]` must be the last character of the line. Keys and
values may be empty (a `Run` may be), and the reader still finds the same
boundaries, provided `=` is not a key character and neither a space nor `]`
is a value character (`Delimited`). -/
namespace RaftFrame

/-- Read the longest run of characters of class `p`; return it and what follows. -/
def readRun (p : Char → Bool) : List Char → Run p × List Char
  | [] => (⟨[], fun _ h => nomatch h⟩, [])
  | c :: cs =>
    if h : p c = true then
      (⟨c :: (readRun p cs).1.chars, fun d hd => by
          rcases List.mem_cons.mp hd with rfl | hd'
          · exact h
          · exact (readRun p cs).1.ok d hd'⟩, (readRun p cs).2)
    else (⟨[], fun _ h => nomatch h⟩, c :: cs)

/-- Read fields up to the closing `]`, which must end the line. The first
    argument bounds the number of fields (one more than the line's length is
    always enough); it only makes the recursion structural. -/
def readFieldsFuelOf (k v : Char → Bool) : Nat → List Char → Option (List (FieldOf k v))
  | 0, _ => none
  | n + 1, cs =>
    match cs with
    | [']'] => some []
    | ' ' :: rest =>
      match (readRun k rest).2 with
      | '=' :: r =>
        match readFieldsFuelOf k v n (readRun v r).2 with
        | some fs => some (⟨(readRun k rest).1, (readRun v r).1⟩ :: fs)
        | none => none
      | _ => none
    | _ => none

def readFieldsOf (k v : Char → Bool) (cs : List Char) : Option (List (FieldOf k v)) :=
  readFieldsFuelOf k v (cs.length + 1) cs

/-- The reader for a header line: the literal prefix `[raft`, then fields,
    then `]` as the last character. Anything else is `none`. -/
def readHeaderOf (k v : Char → Bool) : Line → Option (HeaderOf k v)
  | '[' :: 'r' :: 'a' :: 'f' :: 't' :: rest =>
    match readFieldsOf k v rest with
    | some fs => some ⟨fs⟩
    | none => none
  | _ => none

/-- What the round trip needs of the two classes, and nothing more: `=` is not
    a key character, and neither a space nor `]` is a value character. -/
structure Delimited (k v : Char → Bool) : Prop where
  keyEq : k '=' = false
  valSpace : v ' ' = false
  valClose : v ']' = false

/-- Two runs with the same characters are the same run. -/
theorem Run.ext_chars {p : Char → Bool} (a b : Run p) (h : a.chars = b.chars) : a = b := by
  cases a; cases b; cases h; rfl

/-- `readRun` only cuts the text in two; it drops and adds nothing. -/
theorem readRun_split (p : Char → Bool) (cs : List Char) :
    cs = (readRun p cs).1.chars ++ (readRun p cs).2 := by
  induction cs with
  | nil => rfl
  | cons c rest ih =>
    by_cases hc : p c = true
    · simp only [readRun, hc, dite_true, List.cons_append]
      rw [← ih]
    · simp [readRun, hc]

/-- A run followed by a character outside its class is read back whole, and
    reading stops exactly there. -/
theorem readRun_append {p : Char → Bool} (a : Run p) (d : Char) (rest : List Char)
    (hd : p d = false) : readRun p (a.chars ++ d :: rest) = (a, d :: rest) := by
  cases a with
  | mk chars ok =>
    induction chars with
    | nil => simp [readRun, hd]
    | cons c cs ih =>
      have hc : p c = true := ok c (by simp)
      have ih' := ih (fun e he => ok e (by simp [he]))
      simp only [List.cons_append, readRun, hc, dite_true]
      have e1 : (readRun p (cs ++ d :: rest)).1.chars = cs := by rw [ih']
      have e2 : (readRun p (cs ++ d :: rest)).2 = d :: rest := by rw [ih']
      exact Prod.ext (Run.ext_chars _ _ (by simp [e1])) e2

/-- What follows a value is a space (next field) or the closing `]`. -/
theorem renderFieldsOf_tail {k v : Char → Bool} (fs : List (FieldOf k v)) :
    ∃ d r, renderFieldsOf fs ++ [']'] = d :: r ∧ (d = ' ' ∨ d = ']') := by
  cases fs with
  | nil => exact ⟨']', [], rfl, Or.inr rfl⟩
  | cons f rest => exact ⟨' ', _, rfl, Or.inl rfl⟩

theorem readFieldsFuelOf_render {k v : Char → Bool} (hkv : Delimited k v) (fs : List (FieldOf k v)) :
    ∀ n, fs.length < n → readFieldsFuelOf k v n (renderFieldsOf fs ++ [']']) = some fs := by
  induction fs with
  | nil =>
    intro n hn
    cases n with
    | zero => cases hn
    | succ m => rfl
  | cons f rest ih =>
    intro n hn
    cases n with
    | zero => cases hn
    | succ m =>
      have hm : rest.length < m := Nat.lt_of_succ_lt_succ hn
      rcases renderFieldsOf_tail rest with ⟨d, r, hr, hd⟩
      have hd' : v d = false := by
        rcases hd with rfl | rfl
        · exact hkv.valSpace
        · exact hkv.valClose
      have hk : readRun k (f.key.chars ++ '=' :: (f.val.chars ++ (renderFieldsOf rest ++ [']'])))
          = (f.key, '=' :: (f.val.chars ++ (renderFieldsOf rest ++ [']']))) :=
        readRun_append f.key '=' _ hkv.keyEq
      have hv : readRun v (f.val.chars ++ (renderFieldsOf rest ++ [']']))
          = (f.val, renderFieldsOf rest ++ [']']) := by
        rw [hr]; exact readRun_append f.val d r hd'
      have hshape : renderFieldsOf (f :: rest) ++ [']']
          = ' ' :: (f.key.chars ++ '=' :: (f.val.chars ++ (renderFieldsOf rest ++ [']']))) := by
        simp [renderFieldsOf]
      rw [hshape]
      simp only [readFieldsFuelOf, hk, hv, ih m hm]

theorem renderFieldsOf_length {k v : Char → Bool} (fs : List (FieldOf k v)) :
    fs.length ≤ (renderFieldsOf fs).length := by
  induction fs with
  | nil => exact Nat.le_refl _
  | cons f rest ih =>
    simp only [renderFieldsOf, List.length_cons, List.length_append]
    omega

theorem readFieldsOf_render {k v : Char → Bool} (hkv : Delimited k v) (fs : List (FieldOf k v)) :
    readFieldsOf k v (renderFieldsOf fs ++ [']']) = some fs := by
  apply readFieldsFuelOf_render hkv
  have := renderFieldsOf_length fs
  simp only [List.length_append, List.length_cons, List.length_nil]
  omega

/-- Header round trip, for any delimited pair of classes: reading a rendered
    header gives back the header, field by field (empty keys and values
    included). -/
theorem readHeaderOf_render {k v : Char → Bool} (hkv : Delimited k v) (h : HeaderOf k v) :
    readHeaderOf k v (renderHeaderOf h) = some h := by
  cases h with
  | mk fields => simp [readHeaderOf, renderHeaderOf, readFieldsOf_render hkv]

/-- The reader rejects a line that does not start with the literal prefix.
    No hypothesis on the classes. -/
theorem readHeaderOf_prefix {k v : Char → Bool} (l : Line) (h : HeaderOf k v)
    (hl : readHeaderOf k v l = some h) : ∃ rest, l = '[' :: 'r' :: 'a' :: 'f' :: 't' :: rest := by
  unfold readHeaderOf at hl
  split at hl
  · exact ⟨_, rfl⟩
  · cases hl

/-- So a line the reader takes for a header is never a content line. -/
theorem readHeaderOf_not_content {k v : Char → Bool} (l : Line) (h : HeaderOf k v)
    (hl : readHeaderOf k v l = some h) : stripGutter l = none := by
  rcases readHeaderOf_prefix l h hl with ⟨rest, rfl⟩
  rfl

theorem readFieldsFuelOf_last {k v : Char → Bool} (n : Nat) :
    ∀ (cs : List Char) (fs : List (FieldOf k v)),
    readFieldsFuelOf k v n cs = some fs → ∃ pre, cs = pre ++ [']'] := by
  induction n with
  | zero => intro cs fs h; cases h
  | succ m ih =>
    intro cs fs h
    unfold readFieldsFuelOf at h
    split at h
    · exact ⟨[], rfl⟩
    · rename_i rest
      split at h
      · rename_i r heq
        split at h
        · rename_i fs' hfs
          rcases ih _ _ hfs with ⟨pre, hpre⟩
          refine ⟨' ' :: ((readRun k rest).1.chars ++ '=' :: ((readRun v r).1.chars ++ pre)), ?_⟩
          have h1 := readRun_split k rest
          have h2 := readRun_split v r
          rw [heq] at h1
          rw [hpre] at h2
          have h3 := h1.trans (congrArg (fun x => (readRun k rest).1.chars ++ '=' :: x) h2)
          simpa using h3
        · cases h
      · cases h
    · cases h

/-- The reader rejects a line that does not end in `]`. No hypothesis on the classes. -/
theorem readHeaderOf_last {k v : Char → Bool} (l : Line) (h : HeaderOf k v)
    (hl : readHeaderOf k v l = some h) : ∃ pre, l = pre ++ [']'] := by
  unfold readHeaderOf at hl
  split at hl
  · rename_i rest
    split at hl
    · rename_i fs hfs
      rcases readFieldsFuelOf_last _ _ _ hfs with ⟨pre, rfl⟩
      exact ⟨'[' :: 'r' :: 'a' :: 'f' :: 't' :: pre, rfl⟩
    · cases hl
  · cases hl

/-! ### Frames back into items -/

/-- Read one frame back as an item: the header from the head line, the text
    from the body lines joined with `\n`. `none` when the head is not a
    header line. -/
def frameItemOf (k v : Char → Bool) (f : Frame) : Option (HeaderOf k v × List Char) :=
  match readHeaderOf k v f.head with
  | some h => some (h, joinLines f.body)
  | none => none

theorem joinLines_cons_cons (c : Char) (l : Line) (ls : List Line) :
    joinLines ((c :: l) :: ls) = c :: joinLines (l :: ls) := by
  cases ls <;> rfl

/-- Split then join is the identity on text whose only break character is `\n`. -/
theorem join_split (s : List Char) (h : ∀ c ∈ s, isBreak c = true → c = '\n') :
    joinLines (splitLines s) = s := by
  induction s with
  | nil => rfl
  | cons c cs ih =>
    have ih' := ih (fun d hd => h d (by simp [hd]))
    cases hs : splitLines cs with
    | nil => exact absurd hs (splitLines_ne_nil cs)
    | cons l ls =>
      rw [hs] at ih'
      by_cases hb : isBreak c = true
      · have hc : c = '\n' := h c (by simp) hb
        subst hc
        simp [splitLines, hs, hb, joinLines, ih']
      · simp [splitLines, hs, hb, joinLines_cons_cons, ih']

theorem frameItemOf_mkFrameOf {k v : Char → Bool} (hkv : Delimited k v)
    (item : HeaderOf k v × List Char) :
    frameItemOf k v (mkFrameOf item) = some (item.1, joinLines (splitLines item.2)) := by
  simp [frameItemOf, mkFrameOf, readHeaderOf_render hkv]

theorem mapM_frameItemOf {k v : Char → Bool} (hkv : Delimited k v)
    (items : List (HeaderOf k v × List Char)) :
    (items.map mkFrameOf).mapM (frameItemOf k v)
      = some (items.map (fun item => (item.1, joinLines (splitLines item.2)))) := by
  induction items with
  | nil => rfl
  | cons a rest ih => simp [List.mapM_cons, frameItemOf_mkFrameOf hkv, ih] at *

theorem map_join_split {α : Type} (items : List (α × List Char))
    (hbr : ∀ item ∈ items, ∀ c ∈ item.2, isBreak c = true → c = '\n') :
    items.map (fun item => (item.1, joinLines (splitLines item.2))) = items := by
  induction items with
  | nil => rfl
  | cons a rest ih =>
    have ha := join_split a.2 (hbr a (by simp))
    have hrest := ih (fun item hi => hbr item (by simp [hi]))
    simp [ha, hrest]

/-! ### The strict parser with the header reader as its recogniser

For a class that is not a closed alphabet there is no `isRaftLine`. The strict
parser of the general form (`parseWith`) takes any recogniser of Raft lines;
here it is "the header reader reads this line". -/

/-- The line reads as a header with keys of class `k` and values of class `v`. -/
def isHeaderOf (k v : Char → Bool) (l : Line) : Bool := (readHeaderOf k v l).isSome

/-- The recogniser never accepts a content line, whatever the classes are. -/
theorem isHeaderOf_not_content (k v : Char → Bool) (l : Line) (h : isHeaderOf k v l = true) :
    stripGutter l = none := by
  unfold isHeaderOf at h
  cases hr : readHeaderOf k v l with
  | none => rw [hr] at h; cases h
  | some hd => exact readHeaderOf_not_content l hd hr

/-- Main result, strict form, for any delimited pair of classes: the strict
    parser whose Raft lines are exactly the lines the header reader reads
    accepts the output and finds exactly the items Raft wrote, whatever
    characters their contents hold. -/
theorem no_forgery_strictOf {k v : Char → Bool} (hkv : Delimited k v)
    (items : List (HeaderOf k v × List Char)) :
    parseWith (isHeaderOf k v) (render (items.map mkFrameOf)) = some (items.map mkFrameOf) := by
  apply parseWith_render
  intro f hf
  rcases List.mem_map.mp hf with ⟨item, _, rfl⟩
  exact ⟨by simp [isHeaderOf, mkFrameOf, readHeaderOf_render hkv], rfl⟩

theorem items_round_trip_normalizedOf {k v : Char → Bool} (hkv : Delimited k v)
    (items : List (HeaderOf k v × List Char)) :
    (parseWith (isHeaderOf k v) (render (items.map mkFrameOf))).bind
        (fun fs => fs.mapM (frameItemOf k v))
      = some (items.map (fun item => (item.1, joinLines (splitLines item.2)))) := by
  rw [no_forgery_strictOf hkv]
  exact mapM_frameItemOf hkv items

theorem items_round_tripOf {k v : Char → Bool} (hkv : Delimited k v)
    (items : List (HeaderOf k v × List Char))
    (hbr : ∀ item ∈ items, ∀ c ∈ item.2, isBreak c = true → c = '\n') :
    (parseWith (isHeaderOf k v) (render (items.map mkFrameOf))).bind
        (fun fs => fs.mapM (frameItemOf k v)) = some items := by
  rw [items_round_trip_normalizedOf hkv, map_join_split items hbr]

/-! ### The ASCII instance: keys and values of `atomChar` -/

theorem atom_delimited : Delimited atomChar atomChar := ⟨by decide, by decide, by decide⟩

abbrev readAtom : List Char → Atom × List Char := readRun atomChar
abbrev readFieldsFuel : Nat → List Char → Option (List Field) := readFieldsFuelOf atomChar atomChar
abbrev readFields : List Char → Option (List Field) := readFieldsOf atomChar atomChar
/-- The reader for a header line of the closed alphabet. -/
abbrev readHeader : Line → Option Header := readHeaderOf atomChar atomChar
abbrev frameItem : Frame → Option (Header × List Char) := frameItemOf atomChar atomChar

/-- Two atoms with the same characters are the same atom. -/
theorem Atom.ext_chars (a b : Atom) (h : a.chars = b.chars) : a = b := Run.ext_chars a b h

/-- `readAtom` only cuts the text in two; it drops and adds nothing. -/
theorem readAtom_split (cs : List Char) : cs = (readAtom cs).1.chars ++ (readAtom cs).2 :=
  readRun_split atomChar cs

/-- An atom followed by a character that is not a field character is read
    back whole, and reading stops exactly there. -/
theorem readAtom_append (a : Atom) (d : Char) (rest : List Char) (hd : atomChar d = false) :
    readAtom (a.chars ++ d :: rest) = (a, d :: rest) := readRun_append a d rest hd

/-- What follows a value is a space (next field) or the closing `]`. -/
theorem renderFields_tail (fs : List Field) :
    ∃ d r, renderFields fs ++ [']'] = d :: r ∧ atomChar d = false := by
  rcases renderFieldsOf_tail fs with ⟨d, r, hr, rfl | rfl⟩
  · exact ⟨_, r, hr, by decide⟩
  · exact ⟨_, r, hr, by decide⟩

theorem readFieldsFuel_render (fs : List Field) :
    ∀ n, fs.length < n → readFieldsFuel n (renderFields fs ++ [']']) = some fs :=
  readFieldsFuelOf_render atom_delimited fs

theorem renderFields_length (fs : List Field) : fs.length ≤ (renderFields fs).length :=
  renderFieldsOf_length fs

theorem readFields_render (fs : List Field) : readFields (renderFields fs ++ [']']) = some fs :=
  readFieldsOf_render atom_delimited fs

/-- Header round trip: reading a rendered header gives back the header, field
    by field, for every header (empty keys and values included). -/
theorem readHeader_render (h : Header) : readHeader (renderHeader h) = some h :=
  readHeaderOf_render atom_delimited h

/-- The reader rejects a line that does not start with the literal prefix. -/
theorem readHeader_prefix (l : Line) (h : Header) (hl : readHeader l = some h) :
    ∃ rest, l = '[' :: 'r' :: 'a' :: 'f' :: 't' :: rest := readHeaderOf_prefix l h hl

theorem readFieldsFuel_last (n : Nat) : ∀ (cs : List Char) (fs : List Field),
    readFieldsFuel n cs = some fs → ∃ pre, cs = pre ++ [']'] := readFieldsFuelOf_last n

/-- The reader rejects a line that does not end in `]`. -/
theorem readHeader_last (l : Line) (h : Header) (hl : readHeader l = some h) :
    ∃ pre, l = pre ++ [']'] := readHeaderOf_last l h hl

theorem frameItem_mkFrame (item : Header × List Char) :
    frameItem (mkFrame item) = some (item.1, joinLines (splitLines item.2)) :=
  frameItemOf_mkFrameOf atom_delimited item

theorem mapM_frameItem (items : List (Header × List Char)) :
    (items.map mkFrame).mapM frameItem
      = some (items.map (fun item => (item.1, joinLines (splitLines item.2)))) :=
  mapM_frameItemOf atom_delimited items

/-- Items round trip, general form, no hypothesis: reading back what Raft
    rendered gives one item per frame, in order, each with its own header and
    its text with every break character written as `\n`. -/
theorem items_round_trip_normalized (items : List (Header × List Char)) :
    (parseStrict (render (items.map mkFrame))).bind (fun fs => fs.mapM frameItem)
      = some (items.map (fun item => (item.1, joinLines (splitLines item.2)))) := by
  rw [no_forgery_strict]
  exact mapM_frameItem items

/-- Items round trip: when the only break character in each item's text is
    `\n`, reading back what Raft rendered gives exactly the items. -/
theorem items_round_trip (items : List (Header × List Char))
    (hbr : ∀ item ∈ items, ∀ c ∈ item.2, isBreak c = true → c = '\n') :
    (parseStrict (render (items.map mkFrame))).bind (fun fs => fs.mapM frameItem) = some items := by
  rw [items_round_trip_normalized, map_join_split items hbr]

/-! ### The value instance: `atomChar` keys, values of the shipped value class

These are the headers the product prints: `emoji=👍`, `reactors=@a,@b`,
`from=?`, `who=@中文`. What is proved is the structure (where fields begin and
end, that a header is one line and never a content line, that content cannot
forge one). WHICH values a given field may hold is not modelled here. -/

theorem value_delimited : Delimited atomChar valueChar := ⟨by decide, by decide, by decide⟩

/-- The reader for a header line whose values are of the shipped value class. -/
abbrev readValueHeader : Line → Option ValueHeader := readHeaderOf atomChar valueChar
abbrev valueFrameItem : Frame → Option (ValueHeader × List Char) := frameItemOf atomChar valueChar
/-- The line reads as such a header. -/
abbrev isValueHeader : Line → Bool := isHeaderOf atomChar valueChar

/-- Every header of the closed alphabet is a header of the value class, with
    the same characters. -/
def Header.toValue (h : Header) : ValueHeader :=
  ⟨h.fields.map (fun f => ⟨f.key, ⟨f.val.chars, fun c hc => atomChar_valueChar c (f.val.ok c hc)⟩⟩)⟩

theorem renderValueHeader_toValue (h : Header) : renderValueHeader h.toValue = renderHeader h := by
  cases h with
  | mk fields =>
    have : ∀ fs : List Field, renderFieldsOf (Header.toValue ⟨fs⟩).fields = renderFieldsOf fs := by
      intro fs
      induction fs with
      | nil => rfl
      | cons f rest ih => simp only [Header.toValue, List.map_cons, renderFieldsOf] at *; rw [ih]
    simp only [renderHeaderOf, this]

/-- Header round trip for the value class. -/
theorem readValueHeader_render (h : ValueHeader) :
    readValueHeader (renderValueHeader h) = some h := readHeaderOf_render value_delimited h

/-- The reader rejects a line that does not start with the literal prefix. -/
theorem readValueHeader_prefix (l : Line) (h : ValueHeader) (hl : readValueHeader l = some h) :
    ∃ rest, l = '[' :: 'r' :: 'a' :: 'f' :: 't' :: rest := readHeaderOf_prefix l h hl

/-- The reader rejects a line that does not end in `]`. -/
theorem readValueHeader_last (l : Line) (h : ValueHeader) (hl : readValueHeader l = some h) :
    ∃ pre, l = pre ++ [']'] := readHeaderOf_last l h hl

/-- A line the reader takes for a header is never a content line. -/
theorem readValueHeader_not_content (l : Line) (h : ValueHeader)
    (hl : readValueHeader l = some h) : stripGutter l = none := readHeaderOf_not_content l h hl

/-- Main result, strict form, for value-class headers. -/
theorem no_forgery_value_strict (items : List (ValueHeader × List Char)) :
    parseWith isValueHeader (render (items.map mkValueFrame)) = some (items.map mkValueFrame) :=
  no_forgery_strictOf value_delimited items

/-- Items round trip for value-class headers, no hypothesis on the text. -/
theorem value_items_round_trip_normalized (items : List (ValueHeader × List Char)) :
    (parseWith isValueHeader (render (items.map mkValueFrame))).bind
        (fun fs => fs.mapM valueFrameItem)
      = some (items.map (fun item => (item.1, joinLines (splitLines item.2)))) :=
  items_round_trip_normalizedOf value_delimited items

/-- Items round trip for value-class headers: when the only break character in
    each item's text is `\n`, reading back gives exactly the items. -/
theorem value_items_round_trip (items : List (ValueHeader × List Char))
    (hbr : ∀ item ∈ items, ∀ c ∈ item.2, isBreak c = true → c = '\n') :
    (parseWith isValueHeader (render (items.map mkValueFrame))).bind
        (fun fs => fs.mapM valueFrameItem) = some items :=
  items_round_tripOf value_delimited items hbr

end RaftFrame

#print axioms RaftFrame.no_forgery
#print axioms RaftFrame.parse_render
#print axioms RaftFrame.content_lines_guttered
#print axioms RaftFrame.splitLines_no_break
#print axioms RaftFrame.atomChar_not_break
#print axioms RaftFrame.no_forgery_strict
#print axioms RaftFrame.content_not_raftLine
#print axioms RaftFrame.parseWith_render
#print axioms RaftFrame.template_not_content
#print axioms RaftFrame.split_join
#print axioms RaftFrame.readHeader_render
#print axioms RaftFrame.items_round_trip_normalized
#print axioms RaftFrame.items_round_trip
#print axioms RaftFrame.readHeaderOf_render
#print axioms RaftFrame.readHeaderOf_prefix
#print axioms RaftFrame.readHeaderOf_last
#print axioms RaftFrame.readHeaderOf_not_content
#print axioms RaftFrame.renderHeaderOf_lineSafe
#print axioms RaftFrame.no_forgery_strictOf
#print axioms RaftFrame.items_round_tripOf
#print axioms RaftFrame.readHeader_prefix
#print axioms RaftFrame.readHeader_last
#print axioms RaftFrame.renderHeader_isRaftLine
#print axioms RaftFrame.atomChar_lineSafe
#print axioms RaftFrame.atomChar_valueChar
#print axioms RaftFrame.valueChar_not_break
#print axioms RaftFrame.valueChar_lineSafe
#print axioms RaftFrame.renderValueHeader_toValue
#print axioms RaftFrame.renderValueHeader_not_content
#print axioms RaftFrame.renderValueHeader_lineSafe
#print axioms RaftFrame.renderValueHeader_no_break
#print axioms RaftFrame.readValueHeader_render
#print axioms RaftFrame.readValueHeader_prefix
#print axioms RaftFrame.readValueHeader_last
#print axioms RaftFrame.readValueHeader_not_content
#print axioms RaftFrame.no_forgery_value
#print axioms RaftFrame.no_forgery_value_strict
#print axioms RaftFrame.value_items_round_trip_normalized
#print axioms RaftFrame.value_items_round_trip
