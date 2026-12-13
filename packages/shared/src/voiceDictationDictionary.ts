/**
 * Shared personal voice dictation dictionary limits, term validation,
 * prompt-injection defense-in-depth sanitization, and conservative local
 * post-send edit-diff candidate extraction (#wg-live:#47).
 *
 * Kept as a zero-dependency leaf module (no Zod, no DOM) so Web, Desktop,
 * Server, and cross-platform vector tests can import it without pulling
 * contract schemas into cold startup bundles, and Mobile (Kotlin / Swift) can
 * mirror the exact same rules pinned by
 * `testVectors/voiceDictationDictionaryDiff.vectors.json`.
 */

/**
 * Fixed Raft product glossary sent on every dictation permit (<= 40 entries,
 * each <= 20 chars). Never trimmed when merging with conversation-specific
 * hotwords; maintained in one place for Web, Desktop, Mobile, and Server.
 */
export const VOICE_DICTATION_FIXED_GLOSSARY = [
  "Raft",
  "Server",
  "Computer",
  "Agent",
  "Worker",
  "Artifact",
  "joint channel",
  "外部频道",
  "联合频道",
  "thread",
  "Action Card",
  "Labs",
  "Vault",
  "Stamp",
  "Canary",
  "Raft App",
  "Claude Code",
  "Codex",
  "OpenCode",
  "Antigravity",
  "Cursor",
  "Grok",
  "Kimi",
  "feature flag",
  "MCP",
] as const;

/** Stable personal dictionary limits returned by `GET /api/voice/dictation/dictionary`. */
export const VOICE_DICTATION_DICTIONARY_LIMITS = /*#__PURE__*/ Object.freeze({
  /** Maximum entries stored per user account. */
  maxEntries: 200,
  /** Maximum Unicode code points per stored term (matches holt-live `CTX_TERM_CHARS = 60`). */
  maxTermCodePoints: 60,
  /** Maximum Unicode code points for a term to also enter `permit.hot` (matches `HOT_CHARS = 20`). */
  hotwordMaxCodePoints: 20,
  /** Maximum personal dictionary entries injected into `permit.hot` (weight 4, within `HOT_MAX = 100`). */
  maxInjectedHot: 40,
  /** Maximum personal dictionary entries injected into `context.terms` (within `CTX_TERMS_MAX = 150`). */
  maxInjectedTerms: 80,
});

export type VoiceDictationDictionaryLimits = Readonly<{
  maxEntries: number;
  maxTermCodePoints: number;
  hotwordMaxCodePoints: number;
  maxInjectedHot: number;
  maxInjectedTerms: number;
}>;

/** Maximum whitespace-separated words allowed in a single stored dictionary term. */
export const VOICE_DICTATION_DICTIONARY_MAX_WORDS = 6;

/** Generous wire DoS cap on raw `term` string in `POST /api/voice/dictation/dictionary`. */
export const VOICE_DICTATION_DICTIONARY_TERM_WIRE_MAX_CHARS = 4096;

/** Allowed `source` values when creating/upserting a dictionary entry via `POST`. */
export const VOICE_DICTATION_DICTIONARY_SOURCES = ["manual", "learned"] as const;
export type VoiceDictationDictionarySource = (typeof VOICE_DICTATION_DICTIONARY_SOURCES)[number];

/**
 * Closed-set validation failure reasons returned in `400 invalid_term`
 * (`details.reason`) so Web, Desktop, Android, and iOS can render exact
 * localized messages without re-implementing server validation logic.
 */
export const VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS = [
  "empty",
  "too_long",
  "control_chars",
  "forbidden_chars",
  "too_many_words",
  "not_useful",
] as const;
export type VoiceDictationDictionaryInvalidTermReason =
  (typeof VOICE_DICTATION_DICTIONARY_INVALID_TERM_REASONS)[number];

export type VoiceDictationDictionaryTermValidationResult =
  | { ok: true; term: string; normalizedTerm: string }
  | { ok: false; reason: VoiceDictationDictionaryInvalidTermReason };

/** Control, format, and Unicode line/paragraph separator characters rejected on write and stripped on injection. */
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const CONTROL_OR_FORMAT_GLOBAL_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** Prompt-tag / `<terms>` list delimiter characters rejected on write and stripped on injection. */
const FORBIDDEN_TERM_CHARS_RE = /[<>`,]/;
const FORBIDDEN_TERM_CHARS_GLOBAL_RE = /[<>`,]/g;

/** At least one Unicode letter or number. */
const HAS_LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
/** At least one Unicode letter (auto-learned candidates must contain a letter). */
const HAS_LETTER_RE = /\p{L}/u;

/** Count Unicode code points without splitting surrogate pairs. */
export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

/**
 * Canonical case-insensitive deduplication key for dictionary terms:
 * Unicode NFC + collapsed single-line whitespace + trimmed + lowercased.
 */
export function normalizeVoiceDictationDictionaryKey(raw: string): string {
  return raw.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Unpaired UTF-16 surrogate detector. */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function stripLoneSurrogates(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += text[i]!;
  }
  return out;
}

/**
 * Validate and normalize a user-supplied personal dictionary term.
 * Used identically for manual entries (`source: "manual"`) and confirmed
 * learned entries (`source: "learned"`).
 */
export function validateVoiceDictationDictionaryTerm(
  raw: string,
): VoiceDictationDictionaryTermValidationResult {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (hasLoneSurrogate(raw) || CONTROL_OR_FORMAT_RE.test(raw)) {
    return { ok: false, reason: "control_chars" };
  }
  const collapsed = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (FORBIDDEN_TERM_CHARS_RE.test(collapsed)) {
    return { ok: false, reason: "forbidden_chars" };
  }
  const termCodePoints = countCodePoints(collapsed);
  const normalizedTerm = collapsed.toLowerCase();
  const normalizedCodePoints = countCodePoints(normalizedTerm);
  if (
    termCodePoints > VOICE_DICTATION_DICTIONARY_LIMITS.maxTermCodePoints
    || normalizedCodePoints > VOICE_DICTATION_DICTIONARY_LIMITS.maxTermCodePoints
  ) {
    return { ok: false, reason: "too_long" };
  }
  const words = collapsed.split(" ");
  if (words.length > VOICE_DICTATION_DICTIONARY_MAX_WORDS) {
    return { ok: false, reason: "too_many_words" };
  }
  if (
    (termCodePoints === 1 && /^[\x00-\x7f]$/.test(collapsed))
    || !HAS_LETTER_OR_NUMBER_RE.test(collapsed)
  ) {
    return { ok: false, reason: "not_useful" };
  }
  return { ok: true, term: collapsed, normalizedTerm };
}

const XML_TAG_GLOBAL_RE = /<[^>]*>/g;

/**
 * Defense-in-depth sanitizer applied before injecting stored personal terms
 * into `permit.hot` / `context.terms`: strips XML-like tags, control/format
 * chars, and `<` `>` `` ` `` `,` prompt/list delimiters, collapses whitespace,
 * and re-checks length, word count, and usefulness.
 */
export function sanitizeVoiceDictationPersonalTermForInjection(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const cleaned = stripLoneSurrogates(raw)
    .normalize("NFC")
    .replace(XML_TAG_GLOBAL_RE, " ")
    .replace(CONTROL_OR_FORMAT_GLOBAL_RE, "")
    .replace(FORBIDDEN_TERM_CHARS_GLOBAL_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return undefined;
  const cp = countCodePoints(cleaned);
  if (cp > VOICE_DICTATION_DICTIONARY_LIMITS.maxTermCodePoints) return undefined;
  if (cleaned.split(" ").length > VOICE_DICTATION_DICTIONARY_MAX_WORDS) return undefined;
  if (cp === 1 && /^[\x00-\x7f]$/.test(cleaned)) return undefined;
  if (!HAS_LETTER_OR_NUMBER_RE.test(cleaned)) return undefined;
  return cleaned;
}

// ---------------------------------------------------------------------------
// Conservative local post-send edit-diff candidate extractor (#wg-live:#47)
// ---------------------------------------------------------------------------

/** Thresholds governing the cross-platform post-send edit-diff candidate extractor. */
export const VOICE_DICTATION_DIFF_EXTRACTOR_CONFIG = /*#__PURE__*/ Object.freeze({
  maxMessageCodePoints: 2_000,
  maxEditRatio: 0.35,
  maxHunks: 3,
  minCandidateCodePoints: 2,
  maxCandidateCodePoints: 32,
  maxDeletedCodePoints: 32,
  maxCandidateWords: 3,
  minPureCjkCodePoints: 2,
  maxPureCjkCodePoints: 8,
  maxDigitsInCandidate: 3,
  maxDigitRatioExclusive: 0.4,
  minHexSecretLength: 8,
  minHighEntropyTokenLength: 16,
  maxDiffMatrixCells: 250_000,
});

export interface ExtractVoiceDictationCandidatesInput {
  /** Snapshot of the composer text immediately after dictation finished. */
  dictatedText: string;
  /** Final message text submitted by the user. */
  sentText: string;
  /** User's existing personal dictionary terms (case-insensitively excluded). */
  existingTerms?: readonly string[];
  /** Fixed product glossary terms (defaults to `VOICE_DICTATION_FIXED_GLOSSARY`; case-insensitively excluded). */
  fixedGlossary?: readonly string[];
}

export interface ExtractedVoiceDictationCandidate {
  /** Candidate display term preserving user's casing (NFC-normalized, trimmed). */
  term: string;
  /** Canonical case-insensitive deduplication key. */
  normalizedTerm: string;
}

/**
 * Bounded O(min(m, n))-memory Levenshtein edit ratio over Unicode code points,
 * matching `computeDictationEditMetrics` in the web composer.
 */
export function computeVoiceDictationEditRatio(
  dictatedText: string,
  finalText: string,
): number {
  const aChars = Array.from(dictatedText.trim());
  const bChars = Array.from(finalText.trim());
  const aLen = aChars.length;
  const bLen = bChars.length;
  if (aLen === 0 && bLen === 0) return 0;
  if (aLen === 0 || bLen === 0) return 1;
  if (aLen === bLen && aChars.every((ch, idx) => ch === bChars[idx])) return 0;

  const maxChars = VOICE_DICTATION_DIFF_EXTRACTOR_CONFIG.maxMessageCodePoints;
  const aSlice = aLen > maxChars ? aChars.slice(0, maxChars) : aChars;
  const bSlice = bLen > maxChars ? bChars.slice(0, maxChars) : bChars;
  const short = aSlice.length <= bSlice.length ? aSlice : bSlice;
  const long = aSlice.length <= bSlice.length ? bSlice : aSlice;

  let prev = new Uint32Array(short.length + 1);
  let curr = new Uint32Array(short.length + 1);
  for (let j = 0; j <= short.length; j += 1) prev[j] = j;

  for (let i = 1; i <= long.length; i += 1) {
    curr[0] = i;
    const longCh = long[i - 1];
    for (let j = 1; j <= short.length; j += 1) {
      const cost = longCh === short[j - 1] ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  const tailDiff = Math.abs(
    Math.max(0, aLen - maxChars) - Math.max(0, bLen - maxChars),
  );
  const editDistance = prev[short.length]! + tailDiff;
  const denom = Math.max(aLen, bLen, 1);
  return Math.min(1, Math.round((editDistance / denom) * 10_000) / 10_000);
}

type DiffTokenKind = "code" | "skip" | "cjk" | "word" | "punct";

interface DiffToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly kind: DiffTokenKind;
}

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) // CJK Unified Ideographs Extension A
    || (cp >= 0x4e00 && cp <= 0x9fff) // CJK Unified Ideographs
    || (cp >= 0xf900 && cp <= 0xfaff) // CJK Compatibility Ideographs
    || (cp >= 0x3040 && cp <= 0x30ff) // Hiragana + Katakana
    || (cp >= 0xac00 && cp <= 0xd7af) // Hangul Syllables
  );
}

function isPureCjk(text: string): boolean {
  let hasAny = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (!isCjkCodePoint(cp)) return false;
    hasAny = true;
  }
  return hasAny;
}

function isNonCjkLetterOrDigit(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  if (isCjkCodePoint(cp)) return false;
  return HAS_LETTER_OR_NUMBER_RE.test(ch);
}

function isBoundaryBeforeTag(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1]!;
  return /[\s(\[{（【「『"']/.test(prev);
}

const MARKDOWN_LINK_RE = /\[[^\]\r\n]+\]\([^)\s\r\n]+\)/y;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>()[\]{}"'，。！？；：]+/iy;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/y;
const MENTION_OR_CHANNEL_RE = /[@#][\p{L}\p{N}_./:-]+/uy;
const UNIX_PATH_RE = /(?:~\/|\.{1,2}\/|\/)[A-Za-z0-9._/@~+-]+/y;
const WIN_PATH_RE = /[A-Za-z]:\\[^\s]+/y;
const REL_PATH_RE = /[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/y;
const DOMAIN_RE = /[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.(?:com|org|net|io|dev|ai|app|build|cn|co|gov|edu|me|tv|gg|xyz|cloud|site|info|local|internal|test|invalid)(?=$|[\s,.;:!?()[\]{}"'，。；：！？])/iy;

function matchSticky(re: RegExp, text: string, pos: number): string | null {
  re.lastIndex = pos;
  const match = re.exec(text);
  return match ? match[0] : null;
}

/**
 * Deterministic single-pass tokenizer separating code spans, URLs/emails/paths/
 * mentions, CJK characters, non-CJK identifier words (`holt-live`, `ScopeDB`,
 * `Node.js`, `C++`, `C#`), and punctuation.
 */
function tokenizeForDiff(text: string): DiffToken[] {
  const tokens: DiffToken[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // 1. Fenced code block ```...```
    if (text.startsWith("```", i)) {
      const closeIdx = text.indexOf("```", i + 3);
      const end = closeIdx === -1 ? len : closeIdx + 3;
      tokens.push({ text: text.slice(i, end), start: i, end, kind: "code" });
      i = end;
      continue;
    }

    // 2. Inline code `...` or multi-backtick CommonMark code spans ``...``
    if (ch === "`") {
      let tickCount = 1;
      while (i + tickCount < len && text[i + tickCount] === "`") {
        tickCount += 1;
      }
      const closer = "`".repeat(tickCount);
      let searchFrom = i + tickCount;
      let matchedEnd = -1;
      while (searchFrom < len) {
        const candidateIdx = text.indexOf(closer, searchFrom);
        if (candidateIdx === -1) break;
        const afterEnd = candidateIdx + tickCount;
        const precededByTick = candidateIdx > i + tickCount && text[candidateIdx - 1] === "`";
        const followedByTick = afterEnd < len && text[afterEnd] === "`";
        if (!precededByTick && !followedByTick) {
          if (!text.slice(i + tickCount, candidateIdx).includes("\n")) {
            matchedEnd = afterEnd;
          }
          break;
        }
        searchFrom = afterEnd;
      }
      const end = matchedEnd !== -1 ? matchedEnd : i + tickCount;
      tokens.push({ text: text.slice(i, end), start: i, end, kind: "code" });
      i = end;
      continue;
    }

    // 3. Markdown link [label](url)
    const mdLink = ch === "[" ? matchSticky(MARKDOWN_LINK_RE, text, i) : null;
    if (mdLink) {
      tokens.push({ text: mdLink, start: i, end: i + mdLink.length, kind: "skip" });
      i += mdLink.length;
      continue;
    }

    // 4. URLs, emails, file paths, domains
    const skipMatch =
      matchSticky(URL_RE, text, i)
      ?? matchSticky(EMAIL_RE, text, i)
      ?? matchSticky(UNIX_PATH_RE, text, i)
      ?? matchSticky(WIN_PATH_RE, text, i)
      ?? matchSticky(REL_PATH_RE, text, i)
      ?? matchSticky(DOMAIN_RE, text, i);
    if (skipMatch) {
      tokens.push({ text: skipMatch, start: i, end: i + skipMatch.length, kind: "skip" });
      i += skipMatch.length;
      continue;
    }

    // 5. @mention / #channel at token boundary (so `C#` is not treated as #channel)
    if ((ch === "@" || ch === "#") && isBoundaryBeforeTag(text, i)) {
      const tagMatch = matchSticky(MENTION_OR_CHANNEL_RE, text, i);
      if (tagMatch) {
        tokens.push({ text: tagMatch, start: i, end: i + tagMatch.length, kind: "skip" });
        i += tagMatch.length;
        continue;
      }
    }

    // 6. CJK single-character token
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const glyph = text.slice(i, i + step);
    if (isCjkCodePoint(cp)) {
      tokens.push({ text: glyph, start: i, end: i + step, kind: "cjk" });
      i += step;
      continue;
    }

    // 7. Non-CJK word / technical identifier (keeps internal `-`, `_`, `.`, `'`, trailing `+`/`#`)
    if (isNonCjkLetterOrDigit(glyph)) {
      const start = i;
      i += step;
      while (i < len) {
        const nextCp = text.codePointAt(i)!;
        const nextStep = nextCp > 0xffff ? 2 : 1;
        const nextGlyph = text.slice(i, i + nextStep);
        if (isNonCjkLetterOrDigit(nextGlyph)) {
          i += nextStep;
          continue;
        }
        if (nextGlyph === "+" || nextGlyph === "#") {
          i += nextStep;
          continue;
        }
        if (
          (nextGlyph === "-" || nextGlyph === "_" || nextGlyph === "." || nextGlyph === "'")
          && i + nextStep < len
        ) {
          const afterCp = text.codePointAt(i + nextStep)!;
          const afterStep = afterCp > 0xffff ? 2 : 1;
          const afterGlyph = text.slice(i + nextStep, i + nextStep + afterStep);
          if (isNonCjkLetterOrDigit(afterGlyph)) {
            i += nextStep;
            continue;
          }
        }
        break;
      }
      tokens.push({ text: text.slice(start, i), start, end: i, kind: "word" });
      continue;
    }

    // 8. Punctuation / symbol token
    tokens.push({ text: glyph, start: i, end: i + step, kind: "punct" });
    i += step;
  }

  return tokens;
}

interface TokenDiffHunk {
  deleted: DiffToken[];
  inserted: DiffToken[];
}

const CJK_SEPARATORS = /*#__PURE__*/ new Set(["和", "与", "及", "或", "跟", "同"]);

function diffTokenHunks(a: readonly DiffToken[], b: readonly DiffToken[]): TokenDiffHunk[] | null {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix]!.text === b[prefix]!.text) {
    prefix += 1;
  }

  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1]!.text === b[bEnd - 1]!.text) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const midA = a.slice(prefix, aEnd);
  const midB = b.slice(prefix, bEnd);
  if (midA.length === 0 && midB.length === 0) return [];

  const n = midA.length;
  const m = midB.length;
  if (n * m > VOICE_DICTATION_DIFF_EXTRACTOR_CONFIG.maxDiffMatrixCells) {
    return null;
  }

  // Standard suffix LCS DP table: dp[i * cols + j] = LCS length of midA[i..] and midB[j..].
  const cols = m + 1;
  const dp = new Uint32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i -= 1) {
    const rowOff = i * cols;
    const nextRowOff = (i + 1) * cols;
    const aText = midA[i]!.text;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (aText === midB[j]!.text) {
        dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
      } else {
        const down = dp[nextRowOff + j]!;
        const right = dp[rowOff + j + 1]!;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  type DiffSegment =
    | { kind: "equal"; aTokens: DiffToken[]; bTokens: DiffToken[] }
    | { kind: "hunk"; deleted: DiffToken[]; inserted: DiffToken[] };

  const segments: DiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && midA[i]!.text === midB[j]!.text) {
      const last = segments[segments.length - 1];
      if (last && last.kind === "equal") {
        last.aTokens.push(midA[i]!);
        last.bTokens.push(midB[j]!);
      } else {
        segments.push({ kind: "equal", aTokens: [midA[i]!], bTokens: [midB[j]!] });
      }
      i += 1;
      j += 1;
    } else if (i < n && (j === m || dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!)) {
      const last = segments[segments.length - 1];
      if (last && last.kind === "hunk") {
        last.deleted.push(midA[i]!);
      } else {
        segments.push({ kind: "hunk", deleted: [midA[i]!], inserted: [] });
      }
      i += 1;
    } else {
      const last = segments[segments.length - 1];
      if (last && last.kind === "hunk") {
        last.inserted.push(midB[j]!);
      } else {
        segments.push({ kind: "hunk", deleted: [], inserted: [midB[j]!] });
      }
      j += 1;
    }
  }

  // Merge adjacent CJK hunks separated only by a single accidental shared CJK
  // character (not a list conjunction like 和/与/或), so rewriting a long
  // Chinese clause does not split into spurious sub-fragments.
  const merged: DiffSegment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    const prevPrev = merged[merged.length - 2];
    if (
      seg.kind === "hunk"
      && prev?.kind === "equal"
      && prevPrev?.kind === "hunk"
      && prev.aTokens.length === 1
      && prev.aTokens[0]!.kind === "cjk"
      && !CJK_SEPARATORS.has(prev.aTokens[0]!.text)
      && (prevPrev.inserted[prevPrev.inserted.length - 1]?.kind === "cjk"
        || prevPrev.deleted[prevPrev.deleted.length - 1]?.kind === "cjk")
      && (seg.inserted[0]?.kind === "cjk" || seg.deleted[0]?.kind === "cjk")
    ) {
      merged.pop(); // drop single-char CJK bridge
      prevPrev.deleted.push(...prev.aTokens, ...seg.deleted);
      prevPrev.inserted.push(...prev.bTokens, ...seg.inserted);
      continue;
    }
    merged.push(seg);
  }

  const hunks: TokenDiffHunk[] = [];
  for (const seg of merged) {
    if (seg.kind === "hunk") {
      hunks.push({ deleted: seg.deleted, inserted: seg.inserted });
    }
  }
  return hunks;
}

const EDGE_PUNCT_START_RE = /^[\s("'“‘「『【（[.,;:!?，。；：！？]+/u;
const EDGE_PUNCT_END_RE = /[\s)"'”’」』】）\].,;:!?，。；：！？]+$/u;

const SECRET_PREFIX_RE = /^(?:sk_|sk-|pk_|pk-|rk_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[a-z]?[-_]?|akia[0-9a-z]|asia[0-9a-z]|bearer(?:\s+|$)|hv1\.|hv2\.|eyj[a-z0-9_-]|glpat-|npm_|pypi-|sap_|slock_at_|raft_share_|aiza[0-9a-z_-]|gsk_|xai-|whsec_|hf_|sbp_)/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const IPV6_LIKE_RE = /(?:^|[\s[])[0-9a-f]{1,4}:[0-9a-f:]{2,}(?:$|[\s\]])/i;
const DATE_RE = /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/;
const TIME_RE = /\b\d{1,2}:\d{2}(?::\d{2})?\b/;
const PURE_HEX_RE = /^[0-9a-f]+$/i;
const DECIMAL_DIGIT_RE = /\p{Nd}/u;
const URL_OR_DOMAIN_CANDIDATE_RE = /(?:https?:\/\/|\bwww\.|@|\/|\\|\.(?:com|org|net|io|dev|ai|app|build|cn|co|gov|edu|me|tv|gg|xyz|cloud|site|info|local|internal|test|invalid)$)/i;

const ENGLISH_STOPWORDS = /*#__PURE__*/ new Set([
  "a", "about", "actually", "after", "again", "all", "already", "also", "am", "an",
  "and", "any", "are", "as", "at", "back", "basically", "be", "because", "been",
  "before", "being", "between", "both", "but", "by", "can", "change", "check", "come",
  "could", "day", "did", "do", "does", "doing", "done", "down", "even", "fine",
  "first", "for", "from", "get", "give", "go", "going", "good", "got", "great",
  "had", "has", "have", "he", "hello", "her", "here", "hey", "hi", "him",
  "his", "how", "i", "if", "in", "into", "is", "issue", "it", "its",
  "just", "know", "last", "let", "like", "long", "look", "make", "many", "may",
  "maybe", "me", "more", "most", "much", "my", "need", "new", "next", "no",
  "nope", "not", "now", "of", "off", "ok", "okay", "old", "on", "one",
  "only", "or", "other", "our", "out", "over", "please", "probably", "problem", "put",
  "really", "right", "said", "same", "say", "see", "she", "should", "so", "some",
  "sorry", "start", "still", "stop", "such", "sure", "take", "than", "thank", "thanks",
  "that", "the", "their", "them", "then", "there", "these", "they", "thing", "things",
  "think", "this", "those", "through", "time", "to", "today", "tomorrow", "too", "two",
  "up", "update", "us", "use", "very", "want", "was", "way", "we", "well",
  "were", "what", "when", "where", "which", "while", "who", "will", "with", "work",
  "working", "would", "yeah", "yes", "yesterday", "yet", "you", "your",
]);

const CHINESE_STOPWORDS = /*#__PURE__*/ new Set([
  "我们", "你们", "他们", "她们", "它们", "这个", "那个", "这些", "那些", "这里",
  "那里", "什么", "怎么", "为什么", "可以", "可能", "应该", "需要", "已经", "还是",
  "或者", "而且", "但是", "因为", "所以", "如果", "虽然", "不过", "然后", "接着",
  "另外", "其实", "就是", "不是", "没有", "一个", "一些", "一下", "一点", "一起",
  "一样", "一般", "一直", "非常", "比较", "特别", "稍微", "大概", "肯定", "现在",
  "今天", "明天", "昨天", "刚才", "马上", "之后", "之前", "时候", "方面", "问题",
  "情况", "东西", "事情", "觉得", "认为", "希望", "知道", "看到", "收到", "好的",
  "谢谢", "麻烦", "不好意思", "请问", "大家", "同学", "老师", "可以的", "没问题", "是的",
  "好的呢", "一下吧", "不要", "不能", "不会", "不用", "继续", "开始", "结束", "完成",
]);

function isHighEntropySecretToken(token: string): boolean {
  if (/\s/.test(token)) return false;
  if (token.length < VOICE_DICTATION_DIFF_EXTRACTOR_CONFIG.minHighEntropyTokenLength) {
    return false;
  }
  if (!/^[A-Za-z0-9_.+=-]+$/.test(token)) return false;
  const hasLower = /[a-z]/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasDigit = /[0-9]/.test(token);
  const hasSymbol = /[_.+=-]/.test(token);
  const classes = Number(hasLower) + Number(hasUpper) + Number(hasDigit) + Number(hasSymbol);
  if (classes >= 3 && hasDigit) return true;
  if (hasLower && hasUpper && hasSymbol && token.length >= 20) return true;
  return false;
}

function isStopwordCandidate(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  if (CHINESE_STOPWORDS.has(candidate)) return true;
  if (ENGLISH_STOPWORDS.has(lower)) return true;
  const words = lower.split(" ");
  if (words.length > 1 && words.every((w) => ENGLISH_STOPWORDS.has(w) || CHINESE_STOPWORDS.has(w))) {
    return true;
  }
  return false;
}

function isAtSentenceStart(text: string, startIndex: number): boolean {
  let i = startIndex - 1;
  while (i >= 0 && /\s/.test(text[i]!)) {
    i -= 1;
  }
  if (i < 0) return true;
  return /[.!?。！？\n]/.test(text[i]!);
}

function isSensitiveToken(token: string): boolean {
  if (token.startsWith("#") || token.startsWith("@")) return true;
  if (URL_OR_DOMAIN_CANDIDATE_RE.test(token)) return true;
  if (SECRET_PREFIX_RE.test(token)) return true;
  if (UUID_RE.test(token)) return true;

  const compactHex = token.replace(/[-_]/g, "");
  if (
    compactHex.length >= VOICE_DICTATION_DIFF_EXTRACTOR_CONFIG.minHexSecretLength
    && PURE_HEX_RE.test(compactHex)
  ) {
    return true;
  }

  if (isHighEntropySecretToken(token)) return true;
  return false;
}

function isSensitiveOrNoisyCandidate(candidate: string): boolean {
  if (!HAS_LETTER_RE.test(candidate)) return true;
  if (IPV4_RE.test(candidate) || IPV6_LIKE_RE.test(candidate)) return true;
  if (DATE_RE.test(candidate) || TIME_RE.test(candidate)) return true;
  if (isSensitiveToken(candidate)) return true;

  for (const part of candidate.split(" ")) {
    if (part.length > 0 && isSensitiveToken(part)) return true;
  }

  let digitCount = 0;
  let nonSpaceCp = 0;
  for (const ch of candidate) {
    if (/\s/.test(ch)) continue;
    nonSpaceCp += 1;
    if (DECIMAL_DIGIT_RE.test(ch)) digitCount += 1;
  }
  if (
    digitCount > VOICE_DICTATION_DIFF_EXTRACTOR_CONFIG.maxDigitsInCandidate
    || (nonSpaceCp > 0 && digitCount / nonSpaceCp >= VOICE_DICTATION_DIFF_EXTRACTOR_CONFIG.maxDigitRatioExclusive)
  ) {
    return true;
  }

  if (isStopwordCandidate(candidate)) return true;
  return false;
}

/**
 * Conservatively extract candidate personal dictionary terms from a single
 * submitted message by diffing `dictatedText` (composer snapshot right after
 * dictation) against `sentText` (final sent text).
 *
 * Pure, deterministic, zero-DOM, and mirrored identically on Mobile via
 * `testVectors/voiceDictationDictionaryDiff.vectors.json`.
 */
export function extractVoiceDictationDictionaryCandidates(
  input: ExtractVoiceDictationCandidatesInput,
): ExtractedVoiceDictationCandidate[] {
  const cfg = VOICE_DICTATION_DIFF_EXTRACTOR_CONFIG;
  // Fast UTF-16 DoS bound before normalizing or allocating code-point arrays.
  if (
    input.dictatedText.length > cfg.maxMessageCodePoints * 4
    || input.sentText.length > cfg.maxMessageCodePoints * 4
  ) {
    return [];
  }
  const dictated = stripLoneSurrogates(input.dictatedText).normalize("NFC").trim();
  const sent = stripLoneSurrogates(input.sentText).normalize("NFC").trim();

  if (dictated.length === 0 || sent.length === 0 || dictated === sent) {
    return [];
  }
  if (
    countCodePoints(dictated) > cfg.maxMessageCodePoints
    || countCodePoints(sent) > cfg.maxMessageCodePoints
  ) {
    return [];
  }
  if (computeVoiceDictationEditRatio(dictated, sent) > cfg.maxEditRatio) {
    return [];
  }

  const dictatedTokens = tokenizeForDiff(dictated);
  const sentTokens = tokenizeForDiff(sent);
  const hunks = diffTokenHunks(dictatedTokens, sentTokens);
  if (!hunks || hunks.length === 0 || hunks.length > cfg.maxHunks) {
    return [];
  }

  const known = new Set<string>();
  for (const term of input.fixedGlossary ?? VOICE_DICTATION_FIXED_GLOSSARY) {
    const key = normalizeVoiceDictationDictionaryKey(term);
    if (key) known.add(key);
  }
  for (const term of input.existingTerms ?? []) {
    const key = normalizeVoiceDictationDictionaryKey(term);
    if (key) known.add(key);
  }

  const emitted = new Set<string>();
  const results: ExtractedVoiceDictationCandidate[] = [];

  for (const hunk of hunks) {
    // Local non-empty -> non-empty replacements only (skip pure additions and pure deletions).
    if (hunk.deleted.length === 0 || hunk.inserted.length === 0) continue;
    if (hunk.deleted.some((t) => t.kind === "code" || t.kind === "skip")) continue;
    if (hunk.inserted.some((t) => t.kind === "code" || t.kind === "skip")) continue;

    const firstIns = hunk.inserted[0]!;
    const lastIns = hunk.inserted[hunk.inserted.length - 1]!;
    const firstDel = hunk.deleted[0]!;
    const lastDel = hunk.deleted[hunk.deleted.length - 1]!;

    const rawDeleted = dictated
      .slice(firstDel.start, lastDel.end)
      .replace(EDGE_PUNCT_START_RE, "")
      .replace(EDGE_PUNCT_END_RE, "")
      .replace(/\s+/g, " ")
      .trim();
    if (rawDeleted.length === 0 || countCodePoints(rawDeleted) > cfg.maxDeletedCodePoints) {
      continue;
    }

    const rawInserted = sent
      .slice(firstIns.start, lastIns.end)
      .replace(EDGE_PUNCT_START_RE, "")
      .replace(EDGE_PUNCT_END_RE, "");

    const validated = validateVoiceDictationDictionaryTerm(rawInserted);
    if (!validated.ok) continue;

    const { term, normalizedTerm } = validated;
    const cp = countCodePoints(term);
    if (cp < cfg.minCandidateCodePoints || cp > cfg.maxCandidateCodePoints) continue;
    if (term.split(" ").length > cfg.maxCandidateWords) continue;

    if (isPureCjk(term) && (cp < cfg.minPureCjkCodePoints || cp > cfg.maxPureCjkCodePoints)) {
      continue;
    }

    // Skip trivial sentence-initial Title-Case capitalization (e.g. "hello" -> "Hello").
    const deletedNormalized = normalizeVoiceDictationDictionaryKey(rawDeleted);
    if (
      deletedNormalized === normalizedTerm
      && /^[A-Z][a-z]+$/.test(term)
      && isAtSentenceStart(sent, firstIns.start)
    ) {
      continue;
    }

    if (isSensitiveOrNoisyCandidate(term)) continue;
    const words = normalizedTerm.split(" ");
    const allWordsKnown = words.length > 1
      && words.every((w) => known.has(w) || ENGLISH_STOPWORDS.has(w) || CHINESE_STOPWORDS.has(w));
    if (known.has(normalizedTerm) || allWordsKnown || emitted.has(normalizedTerm)) continue;

    emitted.add(normalizedTerm);
    results.push({ term, normalizedTerm });
  }

  return results;
}
