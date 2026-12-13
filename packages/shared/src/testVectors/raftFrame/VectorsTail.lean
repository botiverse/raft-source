/-
  The tail the vectors are printed with. Not a file Lean checks on its own:
  scripts/generate-raft-frame-vectors.ts writes RaftFrame.lean, then
  `RaftFrame.vecInputs : List (List Nat)` and `RaftFrame.vecHeaderInputs :
  List (List Nat)` (the inputs and headerInputs of raftFrame.vectors.json),
  then this file, into one temporary file and runs Lean on it. It evaluates
  the definitions; the only things proved here are the two `example`s about
  `vecHead`.

  Three things are printed, each under a line naming it:

  `#valueCharExcluded`: every Unicode scalar value `valueChar` is false for,
  in order.

  `#headers`: for each header input `l` (one line, code points), what
  `readValueHeader l` gives: [[0]] when it is refused, else
  [1, a, b] followed by the key and the value of each field in order, where
  a is 1 when `renderValueHeader` of what was read is `l` again, and b is 1
  when the closed-alphabet reader `readHeader` reads `l` too.

  `#vectors`, as follows.

  For each input `s` (code points), with one frame whose head is `vecHead` and
  whose body is `splitLines s`, seven outputs, every line a list of code points:
    0. splitLines s
    1. render [frame]
    2. the body lines of every frame parse (render [frame]) finds, in order
    3. parseStrict (render [frame]): [[1, number of frames, number of body
       lines]], or [[0]] when refused
    4. parseStrict (vecHead :: splitLines s), the same text with no gutter:
       [[1, number of frames]], or [[0]] when refused
    5. [[1]] when isRaftLine s, else [[0]]
    6. stripGutter of each line of splitLines s: [0] when it is not a content
       line, else 1 followed by its text
-/
namespace RaftFrame
def toChars (l : List Nat) : List Char := l.map Char.ofNat
def nats (l : List Char) : List Nat := l.map Char.toNat
/-- A head that is a Raft line here and a frame header to the shipped reader. -/
def vecHead : Line := "[raft value key=k]".toList
example : isRaftLine vecHead = true := by decide
example : stripGutter vecHead = none := by decide
def vecOne (i : List Nat) : List (List (List Nat)) :=
  let s := toChars i
  let fs : List Frame := [⟨vecHead, splitLines s⟩]
  let strictOwn := match parseStrict (render fs) with
    | some r => [[1, r.length, (r.map (fun f => f.body.length)).sum]]
    | none => [[0]]
  let strictRaw := match parseStrict (vecHead :: splitLines s) with
    | some r => [[1, r.length]]
    | none => [[0]]
  [ (splitLines s).map nats,
    (render fs).map nats,
    ((parse (render fs)).map (fun f => f.body.map nats)).flatten,
    strictOwn,
    strictRaw,
    [[if isRaftLine s then 1 else 0]],
    (splitLines s).map (fun l => match stripGutter l with
      | some c => 1 :: nats c
      | none => [0]) ]
/-- Every scalar value `valueChar` is false for, in order. -/
def valueCharExcluded : List Nat := Id.run do
  let mut out : Array Nat := #[]
  for n in [0:0x110000] do
    if n < 0xD800 || 0xDFFF < n then
      if !valueChar (Char.ofNat n) then out := out.push n
  return out.toList
def vecHeader (i : List Nat) : List (List Nat) :=
  let l := toChars i
  match readValueHeader l with
  | none => [[0]]
  | some h =>
    [1, if renderValueHeader h == l then 1 else 0, if (readHeader l).isSome then 1 else 0]
      :: (h.fields.map (fun f => [nats f.key.chars, nats f.val.chars])).flatten
end RaftFrame
#eval IO.println "#valueCharExcluded"
#eval IO.println (repr RaftFrame.valueCharExcluded)
#eval IO.println "#headers"
#eval IO.println (repr (RaftFrame.vecHeaderInputs.map RaftFrame.vecHeader))
#eval IO.println "#vectors"
#eval IO.println (repr (RaftFrame.vecInputs.map RaftFrame.vecOne))
