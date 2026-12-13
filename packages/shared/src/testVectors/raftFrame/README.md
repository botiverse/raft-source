# The Lean-proved core of attached frames

`RaftFrame.lean` is a small model of the agent-facing message format: text is
split into lines on a fixed break table, a line someone else wrote is printed
behind the gutter (U+2502, then a space), and a line is read as content by its
first character alone. Lean 4.36.0 checks it; it has no `sorry` and no `axiom`.

What is proved, for any text at all: every line printed for it is a content
line and holds no break character (`content_lines_guttered`,
`splitLines_no_break`); reading what was rendered gives back exactly the
frames Raft wrote (`parse_render`, `no_forgery`, `no_forgery_strict`,
`parseWith_render`); a line with no gutter character and no break in it is
never a content line (`safe_not_content`, `template_not_content`); lines joined
with a newline split back into the same lines (`split_join`); rendered frames
read back as the same items, one per frame, in order, with each break in the
text written as a newline (`items_round_trip_normalized`), so text whose only
break is a newline comes back unchanged (`items_round_trip`).

## Headers

A header is `[raft key=value key=value]`. Its shape is proved once, for any
class of key characters and any class of value characters, under the
hypotheses each result needs and no more:

- a header line reads back as the same fields (`readHeaderOf_render`), and so
  the strict parser and the items round trip hold (`no_forgery_strictOf`,
  `items_round_trip_normalizedOf`, `items_round_tripOf`): needs only that `=`
  is not a key character and that neither a space nor `]` is a value
  character (`Delimited`);
- the reader accepts only a line that starts with `[raft` and ends with `]`,
  and such a line is never a content line (`readHeaderOf_prefix`,
  `readHeaderOf_last`, `readHeaderOf_not_content`,
  `renderHeaderOf_not_content`, `no_forgeryOf`): no hypothesis;
- a header holds no gutter character and no break, so it stays one line
  (`renderHeaderOf_lineSafe`, with `safe_no_break`): needs that no key or
  value character is the gutter or a break.

It is then stated for two classes.

`atomChar`, for keys and values: ASCII letters and digits and `- _ . : # @ ~ +`.
This is the closed alphabet, and the names are the ones this file always had:
`readHeader_render`, `readHeader_prefix`, `readHeader_last`,
`renderHeader_isRaftLine`, `atomChar_not_break`, `atomChar_lineSafe`,
`no_forgery`, `no_forgery_strict`, `items_round_trip_normalized`,
`items_round_trip`.

`atomChar` keys and `valueChar` values. `valueChar` is the value class of the
shipped header grammar (`RAFT_FRAME_VALUE_SOURCE`): every character except
white space as a JavaScript regular expression reads it, `]`, `=`, the ten
break characters and the gutter. These are the headers the product prints:
`emoji=👍`, `reactors=@a,@b`, `from=?`, `who=@中文`. Proved for them:
`readValueHeader_render`, `readValueHeader_prefix`, `readValueHeader_last`,
`readValueHeader_not_content`, `renderValueHeader_not_content`,
`renderValueHeader_lineSafe`, `renderValueHeader_no_break`,
`valueChar_not_break`, `valueChar_lineSafe`, `no_forgery_value`,
`no_forgery_value_strict`, `value_items_round_trip_normalized`,
`value_items_round_trip`. The old class is inside the new one
(`atomChar_valueChar`, `renderValueHeader_toValue`). Keys stay `atomChar`:
shipped keys are `[a-z][a-z0-9_]*`.

The value class is not a closed alphabet, and nothing here says it is. There
is no `isRaftLine` for it. The strict statement for it goes through the
general form `parseWith`, with "the header reader reads this line"
(`isValueHeader`) as the recogniser of Raft lines.

Lean proves the structure, for every value the header grammar admits: where
fields begin and end, that a header is one line and never a content line,
that content cannot forge one. WHICH values a given field may hold (a handle,
a task ref, one RGI emoji or `:name:`, a time, `?`) is that field's own closed
type. It is
not proved in Lean. It is tested in TypeScript:
`../../agentText/raftFrameHandleClass.test.ts` over every scalar value, and
the emoji tests of `../../agentText/attachedFramesUnder.test.ts`. The value class
admits invisible and look-alike characters (a zero-width space, a Cyrillic
letter that looks Latin). The field types keep invisible characters out: a
handle, and a channel or peer name in a task ref, is letters, digits, `_` and
`-`. They do not keep look-alikes out: a Cyrillic letter is a letter, so it
passes the handle type and the ref type. Only the naming rules applied when a
handle or a channel is created do that (`handleSkeleton.ts`, `validateName`),
and neither this file nor the frame tests cover them.

Not modelled: the kind word after `[raft`, the shipped key shape (the model
takes any `atomChar` run as a key, the empty one included), that a shipped
value is not empty, and that a shipped header naming a key twice is refused.
In those ways only the model's reader takes more lines than the product's;
the test names each.

## Assumed

What is assumed, not proved:

1. Text enters as Unicode scalar values (no lone surrogate).
2. The break table (`isBreak`, ten characters) is every character a reader may
   end a line on.
3. The TypeScript that ships computes the same functions. Checked, not
   assumed: `../../agentText/raftFrameVectors.test.ts` against `raftFrame.vectors.json`. It
   holds exactly for the line split and the gutter test, and for the value
   class: the vectors hold every scalar value `valueChar` is false for, and
   the test asks the shipped grammar about every scalar value. The header
   reader is the product's own; on the header vectors the test checks it
   finds the same fields as Lean's, and says where the model reads more.
4. Scope: only text Raft renders. Text an agent gets another way is not covered.

Files: `RaftFrame.lean` (reference only, nothing imports it); `VectorsTail.lean`
(prints the vectors); `raftFrame.vectors.json` (inputs, header inputs, outputs,
the scalar values outside `valueChar`, both hashes).

## Changing the Lean file

CI does not run Lean. It runs the test, which fails when a Lean file's sha256
is not the one in the vectors file. After any edit, with Lean 4 installed (`lean` on PATH, or `LEAN=<path to lean>`):

    lean packages/shared/src/testVectors/raftFrame/RaftFrame.lean
    pnpm --filter @botiverse/raft-shared generate:raft-frame-vectors

The second checks the proofs too (it refuses `sorry` and new axioms) and
rewrites the vectors. To add a vector, add its code points to `inputs` there;
to add a header line, to `headerInputs`.
