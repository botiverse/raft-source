// A word-level comparison of two short texts (an App's agent text before and
// after an update): the words kept, inserted and deleted, in reading order.
// Words are runs of letters and digits; Han, Hiragana and Katakana count one
// character each (they have no spaces between words); every other character,
// spaces and punctuation included, is its own token. The longest common
// subsequence decides what is kept; a pair too long to compare in a few
// hundred thousand steps reads as the whole text replaced.

export type WordDiffPart = { kind: "same" | "insert" | "delete"; text: string };

const TOKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}\p{M}_]+|\s+|[^]/gu;

/** The most cells the comparison table may have; past it the texts read as replaced. */
const MAX_CELLS = 250_000;

function tokens(text: string): string[] {
  return text.match(TOKEN) ?? [];
}

function push(parts: WordDiffPart[], kind: WordDiffPart["kind"], text: string) {
  const last = parts.at(-1);
  if (last?.kind === kind) last.text += text;
  else parts.push({ kind, text });
}

export function wordDiff(before: string, after: string): WordDiffPart[] {
  if (before === after) return before ? [{ kind: "same", text: before }] : [];
  const a = tokens(before);
  const b = tokens(after);
  const parts: WordDiffPart[] = [];
  if ((a.length + 1) * (b.length + 1) > MAX_CELLS) {
    if (before) parts.push({ kind: "delete", text: before });
    if (after) parts.push({ kind: "insert", text: after });
    return parts;
  }
  // lcs[i][j]: the longest common subsequence of a[i..] and b[j..].
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] = a[i] === b[j]
        ? lcs[(i + 1) * width + j + 1]! + 1
        : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push(parts, "same", a[i]!);
      i += 1;
      j += 1;
    } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      push(parts, "delete", a[i]!);
      i += 1;
    } else {
      push(parts, "insert", b[j]!);
      j += 1;
    }
  }
  for (; i < a.length; i += 1) push(parts, "delete", a[i]!);
  for (; j < b.length; j += 1) push(parts, "insert", b[j]!);
  return parts;
}
