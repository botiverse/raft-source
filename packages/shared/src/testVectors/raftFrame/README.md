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
with a newline split back into the same lines (`split_join`); a header line
reads back as the same fields, and the reader accepts only a line that starts
with `[raft` and ends with `]` (`readHeader_render`, `readHeader_prefix`,
`readHeader_last`); rendered frames read back as the same items, one per
frame, in order, with each break in the text written as a newline
(`items_round_trip_normalized`), so text whose only break is a newline comes
back unchanged (`items_round_trip`).

What is assumed, not proved:

1. Text enters as Unicode scalar values (no lone surrogate).
2. The break table (`isBreak`, ten characters) is every character a reader may
   end a line on.
3. The TypeScript that ships computes the same functions. Checked, not
   assumed: `../../agentText/raftFrameVectors.test.ts` against `raftFrame.vectors.json`. It
   holds exactly for the line split and the gutter test. The header grammar
   and the reader are the product's own (the test says how each relates), and
   the Lean file's comments on generated TypeScript describe a plan.
4. Scope: only text Raft renders. Text an agent gets another way is not covered.

Files: `RaftFrame.lean` (reference only, nothing imports it); `VectorsTail.lean`
(prints the vectors); `raftFrame.vectors.json` (inputs, outputs, both hashes).

## Changing the Lean file

CI does not run Lean. It runs the test, which fails when a Lean file's sha256
is not the one in the vectors file. After any edit, with Lean 4 installed (`lean` on PATH, or `LEAN=<path to lean>`):

    lean packages/shared/src/testVectors/raftFrame/RaftFrame.lean
    pnpm --filter @botiverse/raft-shared generate:raft-frame-vectors

The second checks the proofs too (it refuses `sorry` and new axioms) and
rewrites the vectors. To add a vector, add its code points to `inputs` there.
