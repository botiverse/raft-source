/-
  RaftFrame: the core of the agent-facing message format (#wg-ax:#81), first version.
  Checked with Lean 4.36.0: no errors, no `sorry`.

  What is modelled: text is a list of Unicode scalar values (`Char`), a line is a
  list of characters with no line break in it, and Raft's output is a list of lines.
  A frame is one header line that Raft writes, followed by content lines that
  someone else wrote. Every content line is printed behind the gutter `│ `.

  Trusted base (what we assume and do not prove here):
    T1. Entry: the TypeScript side hands this code Unicode scalar values. A lone
        surrogate in a JS string is replaced by U+FFFD before anything else.
        (In Lean, `Char` is a scalar value by construction, so this is an
        assumption about the boundary, not an `axiom` declaration.)
    T2. `isBreak` below is the complete table of characters that any reader
        (terminal, model tokenizer, our parsers) may treat as ending a line.
    T3. The generated TypeScript computes the same functions as these definitions.
        `atomChar` is ASCII only (`Char.isAlphanum`); the TypeScript must not
        widen it to `\p{L}`/`\p{N}`, and the shared test vectors include
        non-ASCII letters and digits so that a widening fails. A name that is
        not ASCII (handles may be) is not an Atom: it goes through the quoting
        function, not into a header field.
    T4. Scope. The theorems are about text that Raft renders: a delivery, or the
        result of a `raft` command. Text an agent brings in some other way (a
        file it reads, a web page, another tool) never passed through `render`,
        so nothing here says a `[raft ...]` line cannot appear in it. The
        standing prompt says that only Raft's deliveries and `raft` results
        carry frames.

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

/-! ## Headers: a closed grammar -/

/-- Characters allowed in a header field. No space, no `=`, no brackets, no break. -/
def atomChar (c : Char) : Bool :=
  c.isAlphanum || c = '-' || c = '_' || c = '.' || c = ':' ||
  c = '#' || c = '@' || c = '~' || c = '+'

structure Atom where
  chars : List Char
  ok : ∀ c ∈ chars, atomChar c = true

structure Field where
  key : Atom
  val : Atom

structure Header where
  fields : List Field

def renderFields : List Field → List Char
  | [] => []
  | f :: fs => ' ' :: (f.key.chars ++ '=' :: f.val.chars) ++ renderFields fs

/-- `[raft key=value key=value]` -/
def renderHeader (h : Header) : Line :=
  '[' :: 'r' :: 'a' :: 'f' :: 't' :: (renderFields h.fields ++ [']'])

/-! ## Core function 2: frames → lines -/

structure Frame where
  head : Line
  body : List Line

def renderFrame (f : Frame) : List Line :=
  f.head :: f.body.map (gutter ++ ·)

def render (fs : List Frame) : List Line :=
  (fs.map renderFrame).flatten

/-- What Raft prints for one item: its header, then the content behind the gutter. -/
def mkFrame (item : Header × List Char) : Frame :=
  ⟨renderHeader item.1, splitLines item.2⟩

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

theorem renderHeader_not_content (h : Header) : stripGutter (renderHeader h) = none := rfl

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
theorem no_forgery (items : List (Header × List Char)) :
    parse (render (items.map mkFrame)) = items.map mkFrame := by
  apply parse_render
  intro f hf
  rcases List.mem_map.mp hf with ⟨item, _, rfl⟩
  rfl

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
    simp only [renderFields, List.mem_cons, List.mem_append] at hc
    rcases hc with (rfl | h | rfl | h) | h
    · decide
    · simp [raftChar, f.key.ok c h]
    · decide
    · simp [raftChar, f.val.ok c h]
    · exact ih c h

/-- Every header Raft can build is a Raft line. -/
theorem renderHeader_isRaftLine (h : Header) : isRaftLine (renderHeader h) = true := by
  have hf := renderFields_raftChar h.fields
  simp only [isRaftLine, renderHeader, List.isEmpty_cons, Bool.not_false, Bool.true_and,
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

`readHeader` is the reader for the one line shape `renderHeader` writes. It
decides where a field starts and ends from the characters alone: a space
starts a field, `=` ends the key, the next space or `]` ends the value, and
`]` must be the last character of the line. Keys and values may be empty
(an `Atom` may be), and the reader still finds the same boundaries, because
no atom character is a space, `=` or `]`. -/
namespace RaftFrame

/-- Read the longest run of field characters; return it and what follows. -/
def readAtom : List Char → Atom × List Char
  | [] => (⟨[], fun _ h => nomatch h⟩, [])
  | c :: cs =>
    if h : atomChar c = true then
      (⟨c :: (readAtom cs).1.chars, fun d hd => by
          rcases List.mem_cons.mp hd with rfl | hd'
          · exact h
          · exact (readAtom cs).1.ok d hd'⟩, (readAtom cs).2)
    else (⟨[], fun _ h => nomatch h⟩, c :: cs)

/-- Read fields up to the closing `]`, which must end the line. The first
    argument bounds the number of fields (one more than the line's length is
    always enough); it only makes the recursion structural. -/
def readFieldsFuel : Nat → List Char → Option (List Field)
  | 0, _ => none
  | n + 1, cs =>
    match cs with
    | [']'] => some []
    | ' ' :: rest =>
      match (readAtom rest).2 with
      | '=' :: r =>
        match readFieldsFuel n (readAtom r).2 with
        | some fs => some (⟨(readAtom rest).1, (readAtom r).1⟩ :: fs)
        | none => none
      | _ => none
    | _ => none

def readFields (cs : List Char) : Option (List Field) :=
  readFieldsFuel (cs.length + 1) cs

/-- The reader for a header line: the literal prefix `[raft`, then fields,
    then `]` as the last character. Anything else is `none`. -/
def readHeader : Line → Option Header
  | '[' :: 'r' :: 'a' :: 'f' :: 't' :: rest =>
    match readFields rest with
    | some fs => some ⟨fs⟩
    | none => none
  | _ => none

/-- Two atoms with the same characters are the same atom. -/
theorem Atom.ext_chars (a b : Atom) (h : a.chars = b.chars) : a = b := by
  cases a; cases b; cases h; rfl

/-- `readAtom` only cuts the text in two; it drops and adds nothing. -/
theorem readAtom_split (cs : List Char) : cs = (readAtom cs).1.chars ++ (readAtom cs).2 := by
  induction cs with
  | nil => rfl
  | cons c rest ih =>
    by_cases hc : atomChar c = true
    · simp only [readAtom, hc, dite_true, List.cons_append]
      rw [← ih]
    · simp [readAtom, hc]

/-- An atom followed by a character that is not a field character is read
    back whole, and reading stops exactly there. -/
theorem readAtom_append (a : Atom) (d : Char) (rest : List Char) (hd : atomChar d = false) :
    readAtom (a.chars ++ d :: rest) = (a, d :: rest) := by
  cases a with
  | mk chars ok =>
    induction chars with
    | nil => simp [readAtom, hd]
    | cons c cs ih =>
      have hc : atomChar c = true := ok c (by simp)
      have ih' := ih (fun e he => ok e (by simp [he]))
      simp only [List.cons_append, readAtom, hc, dite_true]
      have e1 : (readAtom (cs ++ d :: rest)).1.chars = cs := by rw [ih']
      have e2 : (readAtom (cs ++ d :: rest)).2 = d :: rest := by rw [ih']
      exact Prod.ext (Atom.ext_chars _ _ (by simp [e1])) e2

/-- What follows a value is a space (next field) or the closing `]`. -/
theorem renderFields_tail (fs : List Field) :
    ∃ d r, renderFields fs ++ [']'] = d :: r ∧ atomChar d = false := by
  cases fs with
  | nil => exact ⟨']', [], rfl, by decide⟩
  | cons f rest => exact ⟨' ', _, rfl, by decide⟩

theorem readFieldsFuel_render (fs : List Field) :
    ∀ n, fs.length < n → readFieldsFuel n (renderFields fs ++ [']']) = some fs := by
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
      rcases renderFields_tail rest with ⟨d, r, hr, hd⟩
      have hk : readAtom (f.key.chars ++ '=' :: (f.val.chars ++ (renderFields rest ++ [']'])))
          = (f.key, '=' :: (f.val.chars ++ (renderFields rest ++ [']']))) :=
        readAtom_append f.key '=' _ (by decide)
      have hv : readAtom (f.val.chars ++ (renderFields rest ++ [']']))
          = (f.val, renderFields rest ++ [']']) := by
        rw [hr]; exact readAtom_append f.val d r hd
      have hshape : renderFields (f :: rest) ++ [']']
          = ' ' :: (f.key.chars ++ '=' :: (f.val.chars ++ (renderFields rest ++ [']']))) := by
        simp [renderFields]
      rw [hshape]
      simp only [readFieldsFuel, hk, hv, ih m hm]

theorem renderFields_length (fs : List Field) : fs.length ≤ (renderFields fs).length := by
  induction fs with
  | nil => exact Nat.le_refl _
  | cons f rest ih =>
    simp only [renderFields, List.length_cons, List.length_append]
    omega

theorem readFields_render (fs : List Field) : readFields (renderFields fs ++ [']']) = some fs := by
  apply readFieldsFuel_render
  have := renderFields_length fs
  simp only [List.length_append, List.length_cons, List.length_nil]
  omega

/-- Header round trip: reading a rendered header gives back the header, field
    by field, for every header (empty keys and values included). -/
theorem readHeader_render (h : Header) : readHeader (renderHeader h) = some h := by
  cases h with
  | mk fields => simp [readHeader, renderHeader, readFields_render]

/-- The reader rejects a line that does not start with the literal prefix. -/
theorem readHeader_prefix (l : Line) (h : Header) (hl : readHeader l = some h) :
    ∃ rest, l = '[' :: 'r' :: 'a' :: 'f' :: 't' :: rest := by
  unfold readHeader at hl
  split at hl
  · exact ⟨_, rfl⟩
  · cases hl

theorem readFieldsFuel_last (n : Nat) : ∀ (cs : List Char) (fs : List Field),
    readFieldsFuel n cs = some fs → ∃ pre, cs = pre ++ [']'] := by
  induction n with
  | zero => intro cs fs h; cases h
  | succ m ih =>
    intro cs fs h
    unfold readFieldsFuel at h
    split at h
    · exact ⟨[], rfl⟩
    · rename_i rest
      split at h
      · rename_i r heq
        split at h
        · rename_i fs' hfs
          rcases ih _ _ hfs with ⟨pre, hpre⟩
          refine ⟨' ' :: ((readAtom rest).1.chars ++ '=' :: ((readAtom r).1.chars ++ pre)), ?_⟩
          have h1 := readAtom_split rest
          have h2 := readAtom_split r
          rw [heq] at h1
          rw [hpre] at h2
          have h3 := h1.trans (congrArg (fun x => (readAtom rest).1.chars ++ '=' :: x) h2)
          simpa using h3
        · cases h
      · cases h
    · cases h

/-- The reader rejects a line that does not end in `]`. -/
theorem readHeader_last (l : Line) (h : Header) (hl : readHeader l = some h) :
    ∃ pre, l = pre ++ [']'] := by
  unfold readHeader at hl
  split at hl
  · rename_i rest
    split at hl
    · rename_i fs hfs
      rcases readFieldsFuel_last _ _ _ hfs with ⟨pre, rfl⟩
      exact ⟨'[' :: 'r' :: 'a' :: 'f' :: 't' :: pre, rfl⟩
    · cases hl
  · cases hl

/-! ### Frames back into items -/

/-- Read one frame back as an item: the header from the head line, the text
    from the body lines joined with `\n`. `none` when the head is not a
    header line. -/
def frameItem (f : Frame) : Option (Header × List Char) :=
  match readHeader f.head with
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

theorem frameItem_mkFrame (item : Header × List Char) :
    frameItem (mkFrame item) = some (item.1, joinLines (splitLines item.2)) := by
  simp [frameItem, mkFrame, readHeader_render]

theorem mapM_frameItem (items : List (Header × List Char)) :
    (items.map mkFrame).mapM frameItem
      = some (items.map (fun item => (item.1, joinLines (splitLines item.2)))) := by
  induction items with
  | nil => rfl
  | cons a rest ih => simp [List.mapM_cons, frameItem_mkFrame, ih] at *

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
  rw [items_round_trip_normalized]
  congr 1
  induction items with
  | nil => rfl
  | cons a rest ih =>
    have ha := join_split a.2 (hbr a (by simp))
    have hrest := ih (fun item hi => hbr item (by simp [hi]))
    simp [ha, hrest]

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
